// Interfaccia alla console seriale del firmware reader-station (vedi
// firmware/reader-station/docs/CONSOLE.md). Apre una connessione dedicata, indipendente dallo
// store del writer, e serializza i comandi: una richiesta alla volta.

import { SERIAL_BAUD_RATE, SERIAL_USB_FILTERS } from './webserial';

export const MIN_FIRMWARE_VERSION = '2.0.8';
/** `kConsoleLineBufferSize = 128` nel firmware: 127 caratteri utili per riga. */
export const MAX_COMMAND_LENGTH = 127;
const PROMPT = 'reader> ';
const ENTER_TIMEOUT_MS = 3_000;
const DEFAULT_TIMEOUT_MS = 5_000;
const SCAN_TIMEOUT_MS = 15_000;
/** Tentativi di `wifi scan` quando il firmware risponde con una scansione fallita. */
const SCAN_ATTEMPTS = 3;
const SCAN_RETRY_DELAY_MS = 2_500;

export type ReaderConsoleState = 'disconnected' | 'connecting' | 'ready' | 'busy' | 'rebooting';

export interface ReaderConsoleLogEntry {
	time: string;
	text: string;
	type: 'info' | 'rx' | 'tx' | 'success' | 'error';
}

export interface WifiNetwork {
	ssid: string;
	bssid: string;
	rssi: number;
	channel: number;
	current: boolean;
	saved: boolean;
}

/** Errore con un messaggio già pronto per l'utente. */
export class ReaderConsoleError extends Error {}

// ───────────────────────────────────────────────────────────────────────────────
// Funzioni pure: validazione e parsing
// ───────────────────────────────────────────────────────────────────────────────

const byteLength = (value: string) => new TextEncoder().encode(value).length;

// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

function validateArgument(label: string, value: string): string | null {
	if (value.includes('"')) return `${label} non può contenere il carattere ".`;
	if (CONTROL_CHARS.test(value)) return `${label} contiene caratteri non validi.`;
	return null;
}

/** Racchiude ogni argomento tra virgolette: il tokenizer del firmware non supporta l'escape. */
export function buildCommand(name: string, args: string[]): string {
	return [name, ...args.map((arg) => `"${arg}"`)].join(' ');
}

function validateLength(line: string): string | null {
	return line.length > MAX_COMMAND_LENGTH
		? `Valori troppo lunghi: il comando supera i ${MAX_COMMAND_LENGTH} caratteri accettati dal lettore.`
		: null;
}

export function validateWifi(ssid: string, password: string): string | null {
	const ssidBytes = byteLength(ssid);
	if (ssidBytes === 0) return 'Indica il nome della rete WiFi.';
	if (ssidBytes > 32) return 'Il nome della rete può contenere al massimo 32 byte.';
	if (byteLength(password) > 63) return 'La password può contenere al massimo 63 caratteri.';
	return (
		validateArgument('Il nome della rete', ssid) ??
		validateArgument('La password', password) ??
		validateLength(buildCommand('wifi set', [ssid, password]))
	);
}

export function validateServer(deviceId: string, token: string, apiUrl: string): string | null {
	if (!deviceId) return 'Indica il Device ID.';
	if (!token) return 'Indica il token.';
	if (!/^https?:\/\/\S+$/.test(apiUrl)) return 'Indica un API URL valido (http o https).';
	return (
		validateArgument('Il Device ID', deviceId) ??
		validateArgument('Il token', token) ??
		validateArgument("L'API URL", apiUrl) ??
		validateLength(buildCommand('server set', [deviceId, token, apiUrl]))
	);
}

export function validateRawCommand(line: string): string | null {
	if (!line.trim()) return 'Scrivi un comando.';
	if (CONTROL_CHARS.test(line)) return 'Il comando contiene caratteri non validi.';
	return validateLength(line);
}

/** Estrae la versione dal banner del menu: `=== Reader Station 2.0.9 ===`. */
export function parseFirmwareVersion(text: string): string | null {
	return text.match(/=== Reader Station v?(\S+) ===/)?.[1] ?? null;
}

/** Confronto semver semplificato (solo parti numeriche); negativo se a < b. */
export function compareVersions(a: string, b: string): number {
	const parts = (v: string) => v.split(/[.-]/).map((p) => parseInt(p, 10) || 0);
	const pa = parts(a);
	const pb = parts(b);
	for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
		const diff = (pa[i] ?? 0) - (pb[i] ?? 0);
		if (diff !== 0) return diff;
	}
	return 0;
}

/** Interpreta le righe di `wifi scan`; una rete per SSID, la più forte. */
export function parseWifiScan(lines: string[]): WifiNetwork[] {
	const byName = new Map<string, WifiNetwork>();
	const re = /^\[console\] (.)(.) ssid=(.*) bssid=(\S+) rssi=(-?\d+) channel=(\d+)$/;
	for (const line of lines) {
		const m = line.match(re);
		if (!m || !m[3]) continue;
		const network: WifiNetwork = {
			ssid: m[3],
			bssid: m[4],
			rssi: Number(m[5]),
			channel: Number(m[6]),
			current: m[1] === '*',
			saved: m[2] === '+'
		};
		const existing = byName.get(network.ssid);
		if (!existing || existing.rssi < network.rssi) {
			byName.set(network.ssid, {
				...network,
				current: network.current || (existing?.current ?? false),
				saved: network.saved || (existing?.saved ?? false)
			});
		}
	}
	return [...byName.values()].sort((a, b) => b.rssi - a.rssi);
}

/**
 * Codice di `wifi scan found no networks result=<n>`: 0 = nessuna rete, negativo = scansione
 * fallita (es. -2 mentre il lettore sta tentando di riconnettersi alla rete salvata).
 * `null` se la riga non c'è.
 */
export function parseScanFailure(lines: string[]): number | null {
	for (const line of lines) {
		const m = line.match(/wifi scan found no networks result=(-?\d+)/);
		if (m) return Number(m[1]);
	}
	return null;
}

export interface WifiConnection {
	/** Credenziali WiFi salvate nel lettore. */
	saved: boolean;
	savedSsid: string | null;
	connected: boolean;
	ssid: string | null;
	ip: string | null;
	rssi: number | null;
}

/** Interpreta l'output di `wifi status`. */
export function parseWifiStatus(lines: string[]): WifiConnection | null {
	const main = lines.find((l) => l.startsWith('[console] wifi saved='));
	if (!main) return null;
	const field = (name: string) =>
		main.match(new RegExp(`\\b${name}=(.*?)(?= \\w+=|$)`))?.[1] ?? null;
	const value = (name: string) => {
		const v = field(name);
		return v && !v.startsWith('<') ? v : null;
	};
	const rssi = lines.map((l) => l.match(/\[console\] wifi ap .*rssi=(-?\d+)/)).find(Boolean)?.[1];
	return {
		saved: field('saved') === 'yes',
		savedSsid: value('saved_ssid'),
		connected: field('connected') === 'yes',
		ssid: value('current_ssid'),
		ip: value('ip'),
		rssi: rssi !== undefined ? Number(rssi) : null
	};
}

/** Sostituisce i valori segreti in una riga di log. */
export function maskSecrets(text: string, secrets: Iterable<string>): string {
	let masked = text;
	for (const secret of secrets) {
		if (secret) masked = masked.split(secret).join('••••••');
	}
	return masked;
}

// ───────────────────────────────────────────────────────────────────────────────
// Sessione seriale
// ───────────────────────────────────────────────────────────────────────────────

interface Waiter {
	test: (text: string) => boolean;
	resolve: (text: string) => void;
	reject: (err: Error) => void;
	timer: ReturnType<typeof setTimeout>;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export class ReaderConsole {
	private port: SerialPort | null = null;
	private reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
	private writer: WritableStreamDefaultWriter<Uint8Array> | null = null;
	private closing = false;
	/** Testo ricevuto dall'inizio della richiesta corrente. */
	private rxText = '';
	/** Riga parziale ancora da inviare al log. */
	private rxLine = '';
	private waiters: Waiter[] = [];
	private queue: Promise<unknown> = Promise.resolve();
	private secrets = new Set<string>();

	public state: ReaderConsoleState = 'disconnected';
	public firmwareVersion: string | null = null;
	private stateCallbacks = new Set<(s: ReaderConsoleState) => void>();
	private logCallbacks = new Set<(e: ReaderConsoleLogEntry) => void>();

	onState(cb: (s: ReaderConsoleState) => void): () => void {
		this.stateCallbacks.add(cb);
		return () => this.stateCallbacks.delete(cb);
	}

	onLog(cb: (e: ReaderConsoleLogEntry) => void): () => void {
		this.logCallbacks.add(cb);
		return () => this.logCallbacks.delete(cb);
	}

	private setState(state: ReaderConsoleState) {
		this.state = state;
		for (const cb of this.stateCallbacks) cb(state);
	}

	private log(text: string, type: ReaderConsoleLogEntry['type'] = 'info') {
		const time = new Date().toLocaleTimeString('it-IT');
		const safe = maskSecrets(text, this.secrets);
		for (const cb of this.logCallbacks) cb({ time, text: safe, type });
	}

	/** Mostra il picker del browser e apre la console sulla porta scelta. */
	async connect(): Promise<boolean> {
		let port: SerialPort;
		try {
			port = await navigator.serial.requestPort({ filters: SERIAL_USB_FILTERS });
		} catch {
			return false; // picker annullato
		}
		await this.attach(port);
		return true;
	}

	/**
	 * Apre la porta ed entra in modalità console. DTR/RTS non vengono toccati: su alcune schede
	 * ESP32-S3 la loro attivazione resetta il dispositivo o lo manda in bootloader.
	 */
	async attach(port: SerialPort): Promise<void> {
		await this.disconnect();
		this.closing = false;
		this.setState('connecting');
		try {
			await port.open({ baudRate: SERIAL_BAUD_RATE });
		} catch {
			this.setState('disconnected');
			throw new ReaderConsoleError(
				'Impossibile aprire la porta: potrebbe essere usata da un altro programma o scheda. Chiudili e riprova.'
			);
		}
		this.port = port;
		if (!port.readable || !port.writable) {
			await this.disconnect();
			throw new ReaderConsoleError('Porta non disponibile: scollega e ricollega il cavo USB.');
		}
		this.reader = port.readable.getReader();
		this.writer = port.writable.getWriter();
		void this.readLoop(this.reader);

		try {
			this.firmwareVersion = await this.enterConsole();
		} catch (err) {
			await this.disconnect();
			throw err;
		}
		this.log(
			`Lettore connesso${this.firmwareVersion ? `, firmware ${this.firmwareVersion}` : ''}.`,
			'success'
		);
		this.setState('ready');
	}

	/** Sequenza robusta per arrivare al prompt da qualunque modalità (menu, log, console). */
	private async enterConsole(): Promise<string | null> {
		for (let attempt = 0; attempt < 2; attempt++) {
			this.rxText = '';
			const ready = this.waitFor((t) => /command mode[\s\S]*reader> /.test(t), ENTER_TIMEOUT_MS);
			try {
				await this.write('\x1b');
				await sleep(50);
				await this.write('\r');
				await sleep(50);
				await this.write('exit\r');
				await sleep(150);
				await this.write('c');
				const text = await ready;
				const version = parseFirmwareVersion(text);
				if (version && compareVersions(version, MIN_FIRMWARE_VERSION) < 0) {
					throw new ReaderConsoleError(
						`Versione firmware ${version} non supportata: serve almeno la ${MIN_FIRMWARE_VERSION}. Aggiorna il lettore via OTA.`
					);
				}
				return version;
			} catch (err) {
				ready.catch(() => undefined);
				if (err instanceof ReaderConsoleError) throw err;
			}
		}
		throw new ReaderConsoleError(
			'Il dispositivo non risponde come un lettore: controlla di aver collegato il reader (non il writer), scollega e ricollega il cavo e riprova.'
		);
	}

	/** Chiude la porta. Sicuro da chiamare più volte. */
	async disconnect(): Promise<void> {
		this.closing = true;
		this.rejectWaiters(new ReaderConsoleError('Connessione chiusa.'));
		try {
			await this.reader?.cancel();
		} catch {
			// ignora
		}
		try {
			this.reader?.releaseLock();
		} catch {
			// ignora
		}
		try {
			this.writer?.releaseLock();
		} catch {
			// ignora
		}
		this.reader = null;
		this.writer = null;
		try {
			await this.port?.close();
		} catch {
			// ignora
		}
		this.port = null;
		if (this.state !== 'rebooting') this.setState('disconnected');
	}

	get connected(): boolean {
		return this.state === 'ready' || this.state === 'busy';
	}

	// ─── Comandi ────────────────────────────────────────────────────────────────

	async status(): Promise<string[]> {
		return this.command('status');
	}

	async wifiStatus(): Promise<string[]> {
		return this.command('wifi status');
	}

	/** Stato della connessione WiFi del lettore, da `wifi status`. */
	async wifiConnection(): Promise<WifiConnection> {
		const status = parseWifiStatus(await this.wifiStatus());
		if (!status) throw new ReaderConsoleError('Risposta inattesa dal lettore: controlla il log.');
		return status;
	}

	/**
	 * Cerca le reti visibili. Se il lettore sta tentando di riconnettersi, il firmware risponde
	 * con una scansione fallita (`result` negativo): si riprova qualche volta prima di arrendersi.
	 */
	async wifiScan(): Promise<WifiNetwork[]> {
		for (let attempt = 1; ; attempt++) {
			const lines = await this.command('wifi scan', { timeoutMs: SCAN_TIMEOUT_MS });
			const failure = parseScanFailure(lines);
			if (failure === null || failure >= 0) return parseWifiScan(lines);
			if (attempt >= SCAN_ATTEMPTS) {
				throw new ReaderConsoleError(
					'Il lettore non è riuscito a cercare le reti: probabilmente sta tentando di ricollegarsi alla rete salvata. Riprova tra qualche secondo oppure scrivi il nome della rete a mano.'
				);
			}
			this.log(`Ricerca non riuscita, nuovo tentativo (${attempt + 1}/${SCAN_ATTEMPTS})…`, 'info');
			await sleep(SCAN_RETRY_DELAY_MS);
		}
	}

	async wifiSet(ssid: string, password: string): Promise<void> {
		const error = validateWifi(ssid, password);
		if (error) throw new ReaderConsoleError(error);
		if (password) this.secrets.add(password);
		await this.saveAndReboot(
			buildCommand('wifi set', [ssid, password]),
			'WiFi credentials saved',
			'failed to save WiFi credentials'
		);
	}

	async serverSet(deviceId: string, token: string, apiUrl: string): Promise<void> {
		const error = validateServer(deviceId, token, apiUrl);
		if (error) throw new ReaderConsoleError(error);
		this.secrets.add(token);
		await this.saveAndReboot(
			buildCommand('server set', [deviceId, token, apiUrl]),
			'server credentials saved',
			'failed to save server credentials'
		);
	}

	/** Invia un comando arbitrario. `exit` è escluso: farebbe uscire dalla console. */
	async raw(line: string): Promise<string[]> {
		const error = validateRawCommand(line);
		if (error) throw new ReaderConsoleError(error);
		const trimmed = line.trim();
		if (/^(exit|reboot|reset)(\s|$)/.test(trimmed)) {
			throw new ReaderConsoleError(
				`Il comando "${trimmed.split(/\s/)[0]}" non è disponibile dal terminale: usa i pulsanti dedicati.`
			);
		}
		return this.command(trimmed, { allowUsage: true });
	}

	/** Riavvia il lettore: configurazione e coda offline restano intatte. */
	async reboot(): Promise<void> {
		await this.saveAndReboot('reboot', '[console] rebooting', null);
	}

	private async saveAndReboot(
		line: string,
		successText: string,
		failureText: string | null
	): Promise<void> {
		const output = await this.command(line, {
			done: (t) => t.includes(successText) || (!!failureText && t.includes(failureText))
		});
		const text = output.join('\n');
		if (failureText && text.includes(failureText)) {
			throw new ReaderConsoleError('Il lettore non ha accettato i dati: controlla il log.');
		}
		if (!text.includes(successText)) {
			throw new ReaderConsoleError('Risposta inattesa dal lettore: controlla il log.');
		}
		this.log('Lettore in riavvio… Riconnettiti tra qualche secondo se serve.', 'success');
		this.setState('rebooting');
		await this.disconnect();
		this.setState('disconnected');
	}

	/**
	 * Esegue una riga di comando e restituisce le righe di output (senza echo e prompt).
	 * Le richieste vengono accodate: una sola alla volta.
	 */
	command(
		line: string,
		opts: { timeoutMs?: number; done?: (text: string) => boolean; allowUsage?: boolean } = {}
	): Promise<string[]> {
		const run = async () => {
			if (!this.connected || !this.writer) {
				throw new ReaderConsoleError('Lettore non connesso: premi Connetti.');
			}
			this.setState('busy');
			try {
				this.rxText = '';
				const response = this.waitFor(
					(t) => t.includes(PROMPT) || (opts.done?.(t) ?? false),
					opts.timeoutMs ?? DEFAULT_TIMEOUT_MS
				);
				this.log(`→ ${line}`, 'tx');
				try {
					await this.write(`${line}\r`);
				} catch {
					response.catch(() => undefined);
					throw new ReaderConsoleError('Connessione persa: scollega e ricollega il cavo USB.');
				}
				let text: string;
				try {
					text = await response;
				} catch (err) {
					if (err instanceof ReaderConsoleError) throw err;
					throw new ReaderConsoleError(
						'Nessuna risposta dal lettore: controlla il cavo USB e riprova.'
					);
				}
				const lines = this.outputLines(text, line);
				if (!opts.allowUsage && lines.some((l) => l.startsWith('[console] usage:'))) {
					throw new ReaderConsoleError('Il lettore ha rifiutato gli argomenti del comando.');
				}
				return lines;
			} finally {
				if (this.state === 'busy') this.setState('ready');
			}
		};
		const result = this.queue.then(run, run);
		this.queue = result.catch(() => undefined);
		return result;
	}

	private outputLines(text: string, sentLine: string): string[] {
		const lines = text
			.split('\n')
			.map((l) => l.replace(/\r/g, ''))
			.filter((l) => l.trim() && !l.startsWith(PROMPT.trim()));
		// La prima riga è l'echo del comando inviato.
		if (lines[0]?.trim() === sentLine.trim()) lines.shift();
		return lines;
	}

	// ─── I/O ────────────────────────────────────────────────────────────────────

	private async write(text: string): Promise<void> {
		if (!this.writer) throw new ReaderConsoleError('Lettore non connesso.');
		await this.writer.write(new TextEncoder().encode(text));
	}

	private waitFor(test: (text: string) => boolean, timeoutMs: number): Promise<string> {
		return new Promise((resolve, reject) => {
			if (test(this.rxText)) {
				resolve(this.rxText);
				return;
			}
			const waiter: Waiter = {
				test,
				resolve,
				reject,
				timer: setTimeout(() => {
					this.waiters = this.waiters.filter((w) => w !== waiter);
					reject(new Error('timeout'));
				}, timeoutMs)
			};
			this.waiters.push(waiter);
		});
	}

	private rejectWaiters(err: Error) {
		for (const waiter of this.waiters) {
			clearTimeout(waiter.timer);
			waiter.reject(err);
		}
		this.waiters = [];
	}

	private onText(chunk: string) {
		this.rxText += chunk;
		this.rxLine += chunk;
		const parts = this.rxLine.split('\n');
		this.rxLine = parts.pop() ?? '';
		for (const part of parts) {
			// eslint-disable-next-line no-control-regex
			const clean = part.replace(/[\r\u001b\b]/g, '').trimEnd();
			if (clean.trim()) this.log(clean, 'rx');
		}
		// Il prompt e il menu non terminano con un a capo: non vanno nel log.
		if (this.rxLine === PROMPT || this.rxLine.startsWith('Press a key')) this.rxLine = '';

		for (const waiter of [...this.waiters]) {
			if (waiter.test(this.rxText)) {
				clearTimeout(waiter.timer);
				this.waiters = this.waiters.filter((w) => w !== waiter);
				waiter.resolve(this.rxText);
			}
		}
	}

	private async readLoop(reader: ReadableStreamDefaultReader<Uint8Array>): Promise<void> {
		const decoder = new TextDecoder();
		try {
			while (true) {
				const { value, done } = await reader.read();
				if (done) break;
				if (value) this.onText(decoder.decode(value, { stream: true }));
			}
		} catch {
			// porta sparita (cavo scollegato o riavvio)
		}
		if (!this.closing && this.reader === reader) {
			if (this.state !== 'rebooting') this.log('Connessione persa.', 'error');
			this.rejectWaiters(
				new ReaderConsoleError('Connessione persa: scollega e ricollega il cavo USB.')
			);
			await this.disconnect();
		}
	}
}
