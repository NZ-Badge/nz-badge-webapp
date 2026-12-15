import { describe, expect, it } from 'vitest';
import {
	ReaderConsole,
	ReaderConsoleError,
	buildCommand,
	compareVersions,
	maskSecrets,
	parseFirmwareVersion,
	parseWifiScan,
	validateRawCommand,
	validateServer,
	validateWifi,
	type ReaderConsoleLogEntry
} from './webserial-reader-console';

describe('validatori', () => {
	it('accetta SSID e password con spazi', () => {
		expect(validateWifi('Casa Mia', 'pass con spazi')).toBeNull();
		expect(validateWifi('Rete aperta', '')).toBeNull();
	});

	it('rifiuta virgolette, caratteri di controllo e lunghezze fuori limite', () => {
		expect(validateWifi('', 'x')).toMatch(/nome della rete/);
		expect(validateWifi('a'.repeat(33), 'x')).toMatch(/32 byte/);
		expect(validateWifi('rete', 'p'.repeat(64))).toMatch(/63/);
		expect(validateWifi('rete', 'ab"c')).toMatch(/carattere "/);
		expect(validateWifi('re\tte', 'x')).toMatch(/non validi/);
	});

	it('conta i byte UTF-8 dello SSID', () => {
		expect(validateWifi('è'.repeat(16), '')).toBeNull();
		expect(validateWifi('è'.repeat(17), '')).toMatch(/32 byte/);
	});

	it('blocca i comandi oltre 127 caratteri', () => {
		const token = 't'.repeat(48);
		expect(validateServer('reader-01', token, 'https://badge.example.com')).toBeNull();
		expect(validateServer('reader-01', token, `https://${'x'.repeat(60)}.example.com`)).toMatch(
			/Valori troppo lunghi/
		);
		expect(validateRawCommand('x'.repeat(128))).toMatch(/Valori troppo lunghi/);
	});

	it('richiede un URL http/https', () => {
		expect(validateServer('reader-01', 'tok', 'ftp://x')).toMatch(/API URL/);
	});

	it('racchiude sempre gli argomenti tra virgolette', () => {
		expect(buildCommand('wifi set', ['Casa Mia', ''])).toBe('wifi set "Casa Mia" ""');
	});
});

describe('parser', () => {
	it('legge la versione dal banner', () => {
		expect(parseFirmwareVersion('\n=== Reader Station 2.0.9 ===\n')).toBe('2.0.9');
		expect(parseFirmwareVersion('=== Reader Station v2.1.0 ===')).toBe('2.1.0');
		expect(parseFirmwareVersion('{"ok":true}')).toBeNull();
	});

	it('confronta le versioni', () => {
		expect(compareVersions('2.0.8', '2.0.8')).toBe(0);
		expect(compareVersions('2.0.10', '2.0.8')).toBeGreaterThan(0);
		expect(compareVersions('1.9.9', '2.0.8')).toBeLessThan(0);
	});

	it('interpreta wifi scan, deduplica per SSID e ordina per segnale', () => {
		const networks = parseWifiScan([
			'[console] wifi scan found 3 networks (*=current AP, +=saved SSID)',
			'[console] *+ ssid=Casa Mia bssid=AA:BB rssi=-60 channel=6',
			'[console]    ssid=Ufficio bssid=CC:DD rssi=-40 channel=1',
			'[console]    ssid=Casa Mia bssid=EE:FF rssi=-50 channel=11',
			'[console]    ssid= bssid=00:11 rssi=-30 channel=3'
		]);
		expect(networks.map((n) => n.ssid)).toEqual(['Ufficio', 'Casa Mia']);
		expect(networks[1]).toMatchObject({ rssi: -50, current: true, saved: true });
	});

	it('maschera i segreti', () => {
		expect(maskSecrets('server set "id" "abc123" "url"', ['abc123'])).not.toContain('abc123');
	});
});

// ─── Sessione con un firmware simulato ──────────────────────────────────────────

type Responder = (line: string) => string;

/** Porta finta che riproduce menu, console, echo e prompt del firmware. */
function fakeReaderPort(
	responder: Responder,
	{ banner = '=== Reader Station 2.0.9 ===', answers = true } = {}
) {
	const encoder = new TextEncoder();
	let controller!: ReadableStreamDefaultController<Uint8Array>;
	const written: string[] = [];
	let mode: 'menu' | 'console' = 'menu';
	let line = '';

	const emit = (text: string) => controller.enqueue(encoder.encode(text));
	const menu = () => emit(`\n${banner}\n  [c] console\n  [l] logs\nPress a key to select: `);

	const handleChar = (ch: string) => {
		if (!answers) return;
		if (mode === 'menu') {
			if (ch === 'c') {
				mode = 'console';
				emit('\n[console] command mode; type help\n\nreader> ');
			} else if (ch !== '\r') menu();
			return;
		}
		if (ch === '\r') {
			if (!line) return;
			emit('\r\n');
			const cmd = line;
			line = '';
			if (cmd === 'exit') {
				mode = 'menu';
				menu();
				return;
			}
			emit(responder(cmd));
			emit('\nreader> ');
			return;
		}
		line += ch;
		emit(ch);
	};

	const port = {
		readable: new ReadableStream<Uint8Array>({ start: (c) => void (controller = c) }),
		writable: new WritableStream<Uint8Array>({
			write(chunk) {
				const text = new TextDecoder().decode(chunk);
				written.push(text);
				for (const ch of text) handleChar(ch);
			}
		}),
		open: async () => undefined,
		close: async () => undefined,
		getInfo: () => ({ usbVendorId: 0x303a })
	};
	return { port: port as unknown as SerialPort, written };
}

async function connected(responder: Responder = () => '', options = {}) {
	const { port, written } = fakeReaderPort(responder, options);
	const rc = new ReaderConsole();
	const logs: ReaderConsoleLogEntry[] = [];
	rc.onLog((e) => logs.push(e));
	await rc.attach(port);
	return { rc, written, logs };
}

describe('ReaderConsole', () => {
	it('entra in console e rileva la versione', async () => {
		const { rc } = await connected();
		expect(rc.state).toBe('ready');
		expect(rc.firmwareVersion).toBe('2.0.9');
		await rc.disconnect();
	});

	it('restituisce l’output senza echo e prompt', async () => {
		const { rc } = await connected((cmd) =>
			cmd === 'status' ? '[console] firmware version=2.0.9\n[console] queue pending=0\n' : ''
		);
		expect(await rc.status()).toEqual([
			'[console] firmware version=2.0.9',
			'[console] queue pending=0'
		]);
		await rc.disconnect();
	});

	it('serializza i comandi concorrenti', async () => {
		const { rc } = await connected((cmd) => `[console] got ${cmd}\n`);
		const [a, b] = await Promise.all([rc.raw('help'), rc.raw('queue status')]);
		expect(a).toEqual(['[console] got help']);
		expect(b).toEqual(['[console] got queue status']);
		await rc.disconnect();
	});

	it('salva il WiFi, mostra il riavvio e chiude la porta', async () => {
		const { rc, logs } = await connected((cmd) =>
			cmd.startsWith('wifi set')
				? '[console] WiFi credentials saved, rebooting to apply changes\n'
				: ''
		);
		await rc.wifiSet('Casa Mia', 'segreta 123');
		expect(rc.state).toBe('disconnected');
		expect(logs.some((l) => l.text.includes('riavvio'))).toBe(true);
		expect(logs.some((l) => l.text.includes('segreta 123'))).toBe(false);
	});

	it('segnala il rifiuto del firmware', async () => {
		const { rc } = await connected(() => '[console] failed to save WiFi credentials\n');
		await expect(rc.wifiSet('Casa', 'x')).rejects.toThrow(/non ha accettato/);
		await rc.disconnect();
	});

	it('non scrive mai il token nel log', async () => {
		const token = 'tok_' + 'z'.repeat(40);
		const { rc, logs } = await connected(() => '[console] server credentials saved, rebooting\n');
		await rc.serverSet('reader-01', token, 'https://badge.example.com');
		expect(logs.some((l) => l.text.includes(token))).toBe(false);
	});

	it('tratta usage come errore nei comandi guidati', async () => {
		const { rc } = await connected(() => '[console] usage: wifi status|scan|set\n');
		await expect(rc.wifiStatus()).rejects.toThrow(/rifiutato/);
		await rc.disconnect();
	});

	it('blocca exit, reboot e reset dal terminale libero', async () => {
		const { rc } = await connected();
		await expect(rc.raw('reset')).rejects.toBeInstanceOf(ReaderConsoleError);
		await expect(rc.raw('exit')).rejects.toBeInstanceOf(ReaderConsoleError);
		await rc.disconnect();
	});

	it('rifiuta un firmware troppo vecchio', async () => {
		const { port } = fakeReaderPort(() => '', { banner: '=== Reader Station 2.0.7 ===' });
		await expect(new ReaderConsole().attach(port)).rejects.toThrow(/non supportata/);
	});

	it('riconosce un dispositivo che non è un reader (es. writer)', { timeout: 10_000 }, async () => {
		const { port } = fakeReaderPort(() => '', { answers: false });
		const rc = new ReaderConsole();
		await expect(rc.attach(port)).rejects.toThrow(/non risponde come un lettore/);
		expect(rc.state).toBe('disconnected');
	});
});

describe('wifi status e scansione fallita', () => {
	it('legge una connessione attiva, anche con SSID con spazi', async () => {
		const { parseWifiStatus } = await import('./webserial-reader-console');
		expect(
			parseWifiStatus([
				'[console] wifi saved=yes saved_ssid=Casa Mia runtime=enabled connected=yes current_ssid=Casa Mia ip=192.168.1.20',
				'[console] wifi ap bssid=AA:BB:CC:DD:EE:FF channel=6 rssi=-42'
			])
		).toEqual({
			saved: true,
			savedSsid: 'Casa Mia',
			connected: true,
			ssid: 'Casa Mia',
			ip: '192.168.1.20',
			rssi: -42
		});
	});

	it('legge un lettore non collegato', async () => {
		const { parseWifiStatus } = await import('./webserial-reader-console');
		expect(
			parseWifiStatus([
				'[console] wifi saved=yes saved_ssid=LaBadia_2.4GHz runtime=enabled connected=no current_ssid=<disconnected> ip=<none>'
			])
		).toMatchObject({
			connected: false,
			savedSsid: 'LaBadia_2.4GHz',
			ssid: null,
			ip: null,
			rssi: null
		});
	});

	it('distingue la scansione fallita da zero reti', async () => {
		const { parseScanFailure } = await import('./webserial-reader-console');
		expect(parseScanFailure(['[console] wifi scan found no networks result=-2'])).toBe(-2);
		expect(parseScanFailure(['[console] wifi scan found no networks result=0'])).toBe(0);
		expect(parseScanFailure(['[console] wifi scan found 3 networks'])).toBeNull();
	});

	it('riprova la scansione fallita e poi restituisce le reti', { timeout: 10_000 }, async () => {
		let calls = 0;
		const { rc } = await connected((cmd) => {
			if (cmd !== 'wifi scan') return '';
			calls++;
			return calls === 1
				? '[console] wifi scan found no networks result=-2\n'
				: '[console] wifi scan found 1 networks\n[console]    ssid=Casa bssid=AA rssi=-30 channel=1\n';
		});
		expect((await rc.wifiScan()).map((n) => n.ssid)).toEqual(['Casa']);
		expect(calls).toBe(2);
		await rc.disconnect();
	});

	it(
		'dopo i tentativi segnala il fallimento, non “nessuna rete”',
		{ timeout: 15_000 },
		async () => {
			const { rc } = await connected(() => '[console] wifi scan found no networks result=-2\n');
			await expect(rc.wifiScan()).rejects.toThrow(/non è riuscito a cercare le reti/);
			await rc.disconnect();
		}
	);
});
