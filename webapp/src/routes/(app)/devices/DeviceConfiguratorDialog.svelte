<script lang="ts">
	import { untrack } from 'svelte';
	import { deserialize } from '$app/forms';
	import { Button } from '$lib/components/ui/button';
	import { Input } from '$lib/components/ui/input';
	import { NativeSelect, NativeSelectOption } from '$lib/components/ui/native-select';
	import {
		Dialog,
		DialogContent,
		DialogDescription,
		DialogFooter,
		DialogHeader,
		DialogTitle
	} from '$lib/components/ui/dialog';
	import { Eye, EyeOff, Plug, RefreshCw, Search, Unplug, Wifi } from '@lucide/svelte';
	import {
		ReaderConsole,
		ReaderConsoleError,
		type ReaderConsoleLogEntry,
		type ReaderConsoleState,
		type WifiConnection,
		type WifiNetwork
	} from '$lib/utils/webserial-reader-console';

	type Reader = { id: number; deviceId: string; location: string | null };

	let {
		open = $bindable(false),
		readers,
		apiUrl
	}: { open?: boolean; readers: Reader[]; apiUrl: string } = $props();

	const MAX_LOG_LINES = 500;

	let rc: ReaderConsole | null = null;
	let consoleState = $state<ReaderConsoleState>('disconnected');
	let firmwareVersion = $state<string | null>(null);
	let working = $state(false);
	let outcome = $state<{ tone: 'success' | 'error'; text: string } | null>(null);
	let logs = $state<Array<ReaderConsoleLogEntry & { id: number }>>([]);
	let logContainer = $state<HTMLElement | null>(null);
	let logSeq = 0;

	let networks = $state<WifiNetwork[]>([]);
	let wifiConnection = $state<WifiConnection | null>(null);
	let ssid = $state('');
	let password = $state('');
	let showPassword = $state(false);

	let selectedReaderId = $state('');
	let serverDeviceId = $state('');
	let serverToken = $state('');
	let serverUrl = $state('');
	let confirmRegenerate = $state(false);
	let confirmReboot = $state(false);
	let terminalLine = $state('');

	const ready = $derived(consoleState === 'ready' && !working);
	const connected = $derived(consoleState === 'ready' || consoleState === 'busy');

	// Ogni apertura crea una sessione nuova; la chiusura del dialog chiude sempre la porta.
	$effect(() => {
		if (!open) return;
		const instance = new ReaderConsole();
		rc = instance;
		untrack(() => {
			consoleState = 'disconnected';
			firmwareVersion = null;
			outcome = null;
			logs = [];
			networks = [];
			wifiConnection = null;
			ssid = '';
			password = '';
			serverToken = '';
			serverUrl = apiUrl;
			confirmRegenerate = false;
			confirmReboot = false;
		});
		instance.onState((s) => (consoleState = s));
		instance.onLog((entry) => {
			logs = [...logs.slice(-(MAX_LOG_LINES - 1)), { ...entry, id: logSeq++ }];
		});
		return () => {
			void instance.disconnect();
			if (rc === instance) rc = null;
		};
	});

	$effect(() => {
		if (logs.length > 0 && logContainer) logContainer.scrollTop = logContainer.scrollHeight;
	});

	/** Esegue un'operazione mostrando l'esito; i pulsanti restano disabilitati nel frattempo. */
	async function run(task: () => Promise<string | void>) {
		if (!rc || working) return;
		working = true;
		outcome = null;
		try {
			const message = await task();
			if (message) outcome = { tone: 'success', text: message };
		} catch (err) {
			outcome = {
				tone: 'error',
				text:
					err instanceof ReaderConsoleError
						? err.message
						: 'Operazione non riuscita: controlla il log e riprova.'
			};
		} finally {
			working = false;
		}
	}

	const connect = () =>
		run(async () => {
			if (!(await rc!.connect())) return;
			firmwareVersion = rc!.firmwareVersion;
			return 'Lettore connesso. Ora puoi scegliere la rete WiFi.';
		});

	const disconnect = () => run(async () => void (await rc!.disconnect()));

	const scan = () =>
		run(async () => {
			networks = await rc!.wifiScan();
			if (networks.length === 0) {
				return 'Nessuna rete trovata: avvicina il lettore al router o scrivi il nome a mano.';
			}
			if (!ssid) ssid = (networks.find((n) => n.saved) ?? networks[0]).ssid;
		});

	const checkConnection = () =>
		run(async () => {
			wifiConnection = null;
			wifiConnection = await rc!.wifiConnection();
		});

	const saveWifi = () =>
		run(async () => {
			await rc!.wifiSet(ssid, password);
			password = '';
			return 'WiFi salvato. Il lettore si sta riavviando e si ricollegherà alla nuova rete.';
		});

	const saveServer = () =>
		run(async () => {
			await rc!.serverSet(serverDeviceId.trim(), serverToken.trim(), serverUrl.trim());
			serverToken = '';
			return 'Dati server salvati. Il lettore si sta riavviando.';
		});

	const regenerateAndSend = () =>
		run(async () => {
			confirmRegenerate = false;
			const body = new FormData();
			body.set('id', selectedReaderId);
			const response = await fetch('?/regenerateToken', {
				method: 'POST',
				body,
				headers: { 'x-sveltekit-action': 'true' }
			});
			const result = deserialize(await response.text());
			if (result.type !== 'success' || typeof result.data?.token !== 'string') {
				const error =
					result.type === 'failure' && typeof result.data?.error === 'string'
						? result.data.error
						: 'Impossibile rigenerare il token.';
				throw new ReaderConsoleError(error);
			}
			const deviceId = String(result.data.deviceId);
			serverDeviceId = deviceId;
			try {
				await rc!.serverSet(deviceId, result.data.token, serverUrl.trim());
			} catch (err) {
				// Il token è già cambiato sul server: lo lasciamo nel campo per poter ritentare.
				serverToken = result.data.token;
				throw new ReaderConsoleError(
					`Nuovo token generato ma non inviato al lettore (${
						err instanceof Error ? err.message : 'errore'
					}). Riconnetti il lettore e premi "Salva server": il token è già nel campo.`
				);
			}
			return `Nuovo token inviato a ${deviceId}. Il lettore si sta riavviando.`;
		});

	const quick = (line: string, done: string) =>
		run(async () => {
			await rc!.raw(line);
			return done;
		});

	const reboot = () =>
		run(async () => {
			confirmReboot = false;
			await rc!.reboot();
			return 'Il lettore si sta riavviando. Configurazione e coda offline restano intatte.';
		});

	const sendTerminal = () =>
		run(async () => {
			await rc!.raw(terminalLine);
			terminalLine = '';
		});

	function onReaderSelected() {
		const reader = readers.find((r) => String(r.id) === selectedReaderId);
		if (reader) serverDeviceId = reader.deviceId;
	}

	async function copyLog() {
		await navigator.clipboard.writeText(logs.map((l) => `${l.time} ${l.text}`).join('\n'));
		outcome = { tone: 'success', text: 'Log copiato negli appunti.' };
	}

	const statusText = $derived.by(() => {
		if (consoleState === 'connecting') return 'Connessione in corso…';
		if (consoleState === 'rebooting') return 'Lettore in riavvio…';
		if (connected) return `Connesso${firmwareVersion ? ` – firmware ${firmwareVersion}` : ''}`;
		return 'Non connesso';
	});

	const logTone: Record<ReaderConsoleLogEntry['type'], string> = {
		tx: 'text-yellow-400',
		success: 'font-semibold text-green-400',
		error: 'text-red-400',
		info: 'text-blue-300',
		rx: 'text-green-400'
	};
</script>

<Dialog bind:open>
	<DialogContent class="max-h-[90vh] overflow-y-auto sm:max-w-2xl">
		<DialogHeader>
			<DialogTitle>Configura dispositivo</DialogTitle>
			<DialogDescription>
				Collega il lettore presenze al PC con il cavo USB per cambiare la rete WiFi senza reset:
				configurazione e timbrature in coda restano intatte.
			</DialogDescription>
		</DialogHeader>

		<div class="space-y-5" aria-busy={working}>
			<!-- Connessione -->
			<div class="flex flex-wrap items-center justify-between gap-3 rounded-md border px-4 py-3">
				<span class="inline-flex items-center gap-2 text-sm" aria-live="polite">
					<span
						class="h-2.5 w-2.5 rounded-full {connected
							? 'bg-green-500'
							: consoleState === 'disconnected'
								? 'bg-slate-400'
								: 'animate-pulse bg-amber-400'}"
						aria-hidden="true"
					></span>
					<span class="font-medium">{statusText}</span>
					{#if working}<span class="text-muted-foreground">· Operazione in corso…</span>{/if}
				</span>
				{#if connected}
					<Button
						variant="outline"
						size="sm"
						onclick={disconnect}
						disabled={working}
						data-tutorial-title="Disconnetti"
						data-tutorial-description="Chiude la connessione USB con il lettore. Puoi scollegare il cavo in sicurezza."
					>
						<Unplug size={16} aria-hidden="true" /> Disconnetti
					</Button>
				{:else}
					<Button
						size="sm"
						onclick={connect}
						disabled={working || consoleState === 'connecting'}
						data-tutorial-title="Connetti"
						data-tutorial-description="Mostra l’elenco delle porte USB del browser: scegli il lettore presenze (non il writer). La webapp verifica che sia davvero un reader e ne legge la versione firmware."
					>
						<Plug size={16} aria-hidden="true" /> Connetti
					</Button>
				{/if}
			</div>

			<!-- WiFi: il flusso principale -->
			<fieldset class="space-y-3" disabled={!ready}>
				<legend class="mb-2 text-sm font-semibold">Rete WiFi</legend>
				<div class="grid gap-1.5">
					<label for="cfg-ssid" class="text-sm font-medium">Rete</label>
					<div class="flex gap-2">
						<Input
							id="cfg-ssid"
							list="cfg-networks"
							bind:value={ssid}
							placeholder="Nome della rete (scegli o scrivi)"
							autocomplete="off"
							class="flex-1"
						/>
						<datalist id="cfg-networks">
							{#each networks as network (network.ssid)}
								<option value={network.ssid}
									>{network.rssi} dBm{network.saved ? ' · salvata' : ''}</option
								>
							{/each}
						</datalist>
						<Button
							variant="outline"
							onclick={scan}
							disabled={!ready}
							data-tutorial-title="Cerca reti"
							data-tutorial-description="Chiede al lettore di cercare le reti WiFi che riceve (qualche secondo) e le propone nel campo Rete. Le reti nascoste si possono scrivere a mano."
						>
							<Search size={16} aria-hidden="true" /> Cerca reti
						</Button>
					</div>
				</div>
				{#if wifiConnection}
					<p
						class="flex flex-wrap items-center gap-1.5 text-sm {wifiConnection.connected
							? 'text-green-700 dark:text-green-400'
							: 'text-red-700 dark:text-red-400'}"
						role="status"
					>
						<span
							class="h-2 w-2 rounded-full {wifiConnection.connected
								? 'bg-green-500'
								: 'bg-red-500'}"
							aria-hidden="true"
						></span>
						{#if wifiConnection.connected}
							Collegato a <strong>{wifiConnection.ssid ?? 'rete sconosciuta'}</strong>
							{#if wifiConnection.ip}<span class="text-muted-foreground"
									>· IP {wifiConnection.ip}</span
								>{/if}
							{#if wifiConnection.rssi !== null}<span class="text-muted-foreground"
									>· segnale {wifiConnection.rssi} dBm</span
								>{/if}
						{:else}
							Non collegato
							<span class="text-muted-foreground">
								· {wifiConnection.savedSsid
									? `rete salvata: ${wifiConnection.savedSsid}`
									: 'nessuna rete salvata'}
							</span>
						{/if}
					</p>
				{/if}
				<div class="grid gap-1.5">
					<label for="cfg-password" class="text-sm font-medium">Password</label>
					<div class="flex gap-2">
						<Input
							id="cfg-password"
							type={showPassword ? 'text' : 'password'}
							bind:value={password}
							placeholder="Vuota per una rete aperta"
							autocomplete="off"
							class="flex-1"
						/>
						<Button
							variant="ghost"
							size="icon"
							onclick={() => (showPassword = !showPassword)}
							aria-label={showPassword ? 'Nascondi password' : 'Mostra password'}
							aria-pressed={showPassword}
							data-tutorial-title="Mostra password"
							data-tutorial-description="Mostra o nasconde la password digitata, per controllare di averla scritta correttamente."
						>
							{#if showPassword}<EyeOff size={16} aria-hidden="true" />{:else}<Eye
									size={16}
									aria-hidden="true"
								/>{/if}
						</Button>
					</div>
				</div>
				<div class="flex flex-wrap justify-end gap-2">
					<Button
						variant="outline"
						onclick={checkConnection}
						disabled={!ready}
						data-tutorial-title="Verifica connessione"
						data-tutorial-description="Chiede al lettore se è collegato al WiFi e mostra sotto il campo Rete il nome della rete, l’indirizzo IP e il segnale; se non è collegato indica la rete salvata che sta cercando."
					>
						<Wifi size={16} aria-hidden="true" /> Verifica connessione
					</Button>
					<Button
						onclick={saveWifi}
						disabled={!ready || !ssid}
						data-tutorial-title="Salva WiFi"
						data-tutorial-description="Invia rete e password al lettore, che le salva e si riavvia per collegarsi alla nuova rete. ID, token e coda offline non vengono toccati."
					>
						Salva WiFi
					</Button>
				</div>
			</fieldset>

			{#if outcome}
				<div
					role={outcome.tone === 'error' ? 'alert' : 'status'}
					class="rounded-md border px-4 py-3 text-sm {outcome.tone === 'success'
						? 'border-green-200 bg-green-50 text-green-800 dark:border-green-900 dark:bg-green-950/40 dark:text-green-200'
						: 'border-red-200 bg-red-50 text-red-800 dark:border-red-900 dark:bg-red-950/40 dark:text-red-200'}"
				>
					{outcome.tone === 'success' ? '✔' : '✖'}
					{outcome.text}
				</div>
			{/if}

			<!-- Avanzate -->
			<details class="rounded-md border px-4 py-3">
				<summary class="cursor-pointer text-sm font-semibold">Avanzate</summary>
				<div class="mt-4 space-y-6">
					<fieldset class="space-y-3" disabled={!ready}>
						<legend class="mb-2 text-sm font-semibold">Server e credenziali</legend>
						<div class="grid gap-1.5">
							<label for="cfg-reader" class="text-sm font-medium">Lettore registrato</label>
							<NativeSelect
								id="cfg-reader"
								bind:value={selectedReaderId}
								onchange={onReaderSelected}
								class="w-full"
								selectClass="w-full"
							>
								<NativeSelectOption value="">Scegli un lettore…</NativeSelectOption>
								{#each readers as reader (reader.id)}
									<NativeSelectOption value={String(reader.id)}
										>{reader.deviceId}{reader.location
											? ` – ${reader.location}`
											: ''}</NativeSelectOption
									>
								{/each}
							</NativeSelect>
						</div>
						<div class="grid gap-3 sm:grid-cols-2">
							<div class="grid gap-1.5">
								<label for="cfg-device-id" class="text-sm font-medium">Device ID</label>
								<Input id="cfg-device-id" bind:value={serverDeviceId} autocomplete="off" />
							</div>
							<div class="grid gap-1.5">
								<label for="cfg-token" class="text-sm font-medium">Token</label>
								<Input
									id="cfg-token"
									type="password"
									bind:value={serverToken}
									autocomplete="off"
									placeholder="Incolla il token del lettore"
								/>
							</div>
						</div>
						<div class="grid gap-1.5">
							<label for="cfg-url" class="text-sm font-medium">API URL</label>
							<Input id="cfg-url" bind:value={serverUrl} autocomplete="off" />
						</div>

						{#if confirmRegenerate}
							<div
								class="space-y-3 rounded-md border border-amber-300 bg-amber-50 px-4 py-3 text-sm text-amber-900 dark:border-amber-800 dark:bg-amber-950/40 dark:text-amber-100"
								role="alert"
							>
								<p>
									Il token attuale di <strong>{serverDeviceId}</strong> smetterà subito di funzionare.
									Se l’invio al lettore non riesce dovrai ripeterlo prima che torni operativo.
								</p>
								<div class="flex justify-end gap-2">
									<Button
										variant="outline"
										size="sm"
										onclick={() => (confirmRegenerate = false)}
										data-tutorial="dialog.cancel">Annulla</Button
									>
									<Button
										variant="warning"
										size="sm"
										onclick={regenerateAndSend}
										disabled={!ready}
										data-tutorial-title="Conferma rigenerazione"
										data-tutorial-description="Genera il nuovo token sul server e lo invia subito al lettore collegato insieme a Device ID e API URL."
										>Rigenera e invia</Button
									>
								</div>
							</div>
						{/if}

						<div class="flex flex-wrap justify-end gap-2">
							<Button
								variant="warning"
								onclick={() => (confirmRegenerate = true)}
								disabled={!ready || !selectedReaderId || confirmRegenerate}
								data-tutorial-title="Rigenera token e invia"
								data-tutorial-description="Crea un nuovo token per il lettore scelto e lo scrive nel dispositivo collegato. Utile se il token è andato perso o il lettore è stato sostituito. Il vecchio token viene revocato."
							>
								<RefreshCw size={16} aria-hidden="true" /> Rigenera token e invia
							</Button>
							<Button
								onclick={saveServer}
								disabled={!ready || !serverDeviceId || !serverToken}
								data-tutorial-title="Salva server"
								data-tutorial-description="Scrive nel lettore Device ID, token e indirizzo del server indicati nei campi. Il lettore si riavvia per applicarli."
							>
								Salva server
							</Button>
						</div>
					</fieldset>

					<fieldset class="space-y-2" disabled={!ready}>
						<legend class="mb-2 text-sm font-semibold">Azioni rapide</legend>
						<div class="flex flex-wrap gap-1">
							<Button
								variant="ghost"
								size="sm"
								onclick={() => quick('status', 'Stato letto: vedi il log.')}
								disabled={!ready}
								data-tutorial-title="Leggi stato"
								data-tutorial-description="Mostra nel log versione firmware, stato di connessione, rete, ID lettore, indirizzo del server e coda offline."
								>Leggi stato</Button
							>
							<Button
								variant="ghost"
								size="sm"
								onclick={() => quick('wifi status', 'Stato WiFi letto: vedi il log.')}
								disabled={!ready}
								data-tutorial-title="Stato WiFi"
								data-tutorial-description="Mostra nel log la rete salvata, quella attuale, l’indirizzo IP e la qualità del segnale."
								>Stato WiFi</Button
							>
							<Button
								variant="ghost"
								size="sm"
								onclick={() => quick('queue status', 'Stato coda letto: vedi il log.')}
								disabled={!ready}
								data-tutorial-title="Stato coda"
								data-tutorial-description="Mostra quante timbrature offline il lettore deve ancora inviare al server e lo spazio libero in memoria."
								>Stato coda</Button
							>
							<Button
								variant="ghost"
								size="sm"
								onclick={() =>
									quick('queue sync', 'Sincronizzazione richiesta: avviene in background.')}
								disabled={!ready}
								data-tutorial-title="Sincronizza coda"
								data-tutorial-description="Chiede al lettore di inviare subito al server le timbrature offline in coda, se è collegato alla rete."
								>Sincronizza coda</Button
							>
							<Button
								variant="ghost"
								size="sm"
								onclick={() => quick('ota check', 'Controllo aggiornamenti richiesto.')}
								disabled={!ready}
								data-tutorial-title="Controlla aggiornamenti"
								data-tutorial-description="Chiede al lettore di verificare subito se sul server è attivo un firmware più recente e, nel caso, di installarlo."
								>Controlla aggiornamenti</Button
							>
							{#if confirmReboot}
								<Button
									variant="warning"
									size="sm"
									onclick={reboot}
									disabled={!ready}
									data-tutorial-title="Conferma riavvio"
									data-tutorial-description="Riavvia ora il lettore. La connessione USB verrà chiusa."
									>Conferma riavvio</Button
								>
								<Button
									variant="ghost"
									size="sm"
									onclick={() => (confirmReboot = false)}
									data-tutorial="dialog.cancel">Annulla</Button
								>
							{:else}
								<Button
									variant="warning-ghost"
									size="sm"
									onclick={() => (confirmReboot = true)}
									disabled={!ready}
									data-tutorial-title="Riavvia lettore"
									data-tutorial-description="Chiede conferma e poi riavvia il lettore. Configurazione e timbrature in coda non vengono cancellate."
									>Riavvia lettore</Button
								>
							{/if}
						</div>
					</fieldset>

					<fieldset class="space-y-2" disabled={!ready}>
						<legend class="mb-2 text-sm font-semibold">Terminale</legend>
						<form
							class="flex gap-2"
							onsubmit={(event) => {
								event.preventDefault();
								void sendTerminal();
							}}
						>
							<label for="cfg-terminal" class="sr-only">Comando console</label>
							<Input
								id="cfg-terminal"
								bind:value={terminalLine}
								placeholder="es. help, queue status, state"
								autocomplete="off"
								class="flex-1 font-mono"
							/>
							<Button
								type="submit"
								variant="outline"
								disabled={!ready || !terminalLine.trim()}
								data-tutorial-title="Invia comando"
								data-tutorial-description="Invia al lettore il comando console scritto nel campo e ne mostra la risposta nel log. Per uso tecnico: scrivi help per l’elenco dei comandi."
								>Invia</Button
							>
						</form>
					</fieldset>
				</div>
			</details>

			<!-- Log -->
			<div class="space-y-1">
				<div class="flex items-center justify-between">
					<span class="text-xs font-medium text-muted-foreground">Log seriale</span>
					<Button
						variant="ghost"
						size="sm"
						onclick={copyLog}
						disabled={logs.length === 0}
						data-tutorial-title="Copia log"
						data-tutorial-description="Copia negli appunti le righe del log, utile da inviare all’assistenza. I token non vengono mai mostrati."
						>Copia log</Button
					>
				</div>
				<div
					bind:this={logContainer}
					class="h-44 overflow-y-auto rounded bg-slate-900 p-3 font-mono text-xs"
					role="log"
					aria-label="Log seriale"
				>
					{#if logs.length === 0}
						<span class="text-slate-400 italic">Premi Connetti per iniziare.</span>
					{:else}
						{#each logs as entry (entry.id)}
							<div class={logTone[entry.type]}>
								<span class="text-slate-500">{entry.time}</span>
								{' '}{entry.text}
							</div>
						{/each}
					{/if}
				</div>
			</div>
		</div>

		<DialogFooter>
			<Button
				variant="outline"
				onclick={() => (open = false)}
				data-tutorial-title="Chiudi"
				data-tutorial-description="Chiude il configuratore e la connessione USB con il lettore."
				>Chiudi</Button
			>
		</DialogFooter>
	</DialogContent>
</Dialog>
