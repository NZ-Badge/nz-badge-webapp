<script lang="ts">
	import { enhance } from '$app/forms';
	import {
		Activity,
		CalendarDays,
		CircleCheck,
		Clock,
		LoaderCircle,
		RefreshCw,
		TriangleAlert
	} from '@lucide/svelte';
	import type { SubmitFunction } from '@sveltejs/kit';
	import type { RemoteCheckResult } from '$lib/services/enrollment-remote-check';
	import { Badge } from '$lib/components/ui/badge';
	import { Button } from '$lib/components/ui/button';
	import { DatePicker } from '$lib/components/ui/date-picker';
	import {
		Dialog,
		DialogContent,
		DialogFooter,
		DialogHeader,
		DialogTitle
	} from '$lib/components/ui/dialog';
	import { formatDateIT } from '$lib/utils/date.js';
	import { formatCourseDuration, pluralize } from './format';
	import type { PageData } from './$types';

	let {
		subscriberId,
		enrollment,
		summary,
		endDateValue,
		endDateError
	}: {
		subscriberId: number;
		enrollment: PageData['enrollments'][number];
		summary: PageData['courseAttendance'][number] | undefined;
		/** Valore del campo: quello inviato dopo un errore, altrimenti la data salvata. */
		endDateValue: string;
		endDateError?: string;
	} = $props();

	const resolvableIssues = $derived(summary?.resolvableIssueCount ?? 0);
	const otherIssues = $derived(Math.max(0, (summary?.issues.length ?? 0) - resolvableIssues));
	const lastSession = $derived(summary?.sessions.at(-1));
	const errorId = $derived(`end-date-error-${enrollment.id}`);
	const expired = $derived(enrollment.courseState === 'expired');
	const titleId = $derived(`enrollment-title-${enrollment.id}`);
	// Corsi NON_CONTIGUOUS*: si svolgono solo nelle giornate elencate, non in tutto il periodo.
	const nonContiguous = $derived(enrollment.scheduleMode !== 'CONTIGUOUS');
	const scheduleDays = $derived(nonContiguous ? (enrollment.scheduleDays ?? []) : []);
	const scheduleDaysId = $derived(`enrollment-days-${enrollment.id}`);
	let confirmEndDateOpen = $state(false);
	let proposedEndDate = $state('');
	let endDateForm: HTMLFormElement;
	let endDateConfirmed = false;

	// Verifica con l'API iscrizioni remota: esito locale alla card.
	let remoteCheck = $state<RemoteCheckResult | null>(null);
	let remoteError = $state('');
	let remoteBusy = $state<'check' | 'align' | null>(null);
	let confirmAlignOpen = $state(false);
	let alignForm = $state<HTMLFormElement>();

	function handleRemote(kind: 'check' | 'align'): SubmitFunction {
		return () => {
			remoteBusy = kind;
			remoteError = '';
			return async ({ result, update }) => {
				remoteBusy = null;
				if (result.type === 'success' && result.data?.check) {
					remoteCheck = result.data.check as RemoteCheckResult;
					// Dopo l'allineamento ricarica i dati del box senza toccare i form.
					if (kind === 'align') await update({ reset: false });
				} else if (result.type === 'failure') {
					remoteError = String(result.data?.error ?? 'Verifica non riuscita');
				} else {
					remoteError = 'Verifica non riuscita. Riprova.';
				}
			};
		};
	}

	function confirmAlign() {
		confirmAlignOpen = false;
		alignForm?.requestSubmit();
	}

	const remoteCheckedAt = $derived(
		remoteCheck
			? new Date(remoteCheck.checkedAt).toLocaleTimeString('it-IT', {
					timeZone: 'Europe/Rome',
					hour: '2-digit',
					minute: '2-digit'
				})
			: ''
	);

	function confirmEndDateChange() {
		confirmEndDateOpen = false;
		endDateConfirmed = true;
		endDateForm.requestSubmit();
	}
</script>

{#snippet notice(tone: 'warning' | 'danger' | 'positive' | 'muted', title: string, text: string)}
	<div
		class="mt-3 flex gap-3 rounded-lg border p-3 {tone === 'warning'
			? 'border-amber-300 bg-amber-50 text-amber-950'
			: tone === 'danger'
				? 'border-red-200 bg-red-50 text-red-950'
				: tone === 'positive'
					? 'border-emerald-200 bg-emerald-50 text-emerald-950'
					: 'bg-muted/40'}"
	>
		{#if tone === 'positive'}
			<CircleCheck class="mt-0.5 shrink-0" size={18} aria-hidden="true" />
		{:else if tone === 'muted'}
			<Activity class="mt-0.5 shrink-0 text-muted-foreground" size={18} aria-hidden="true" />
		{:else}
			<TriangleAlert class="mt-0.5 shrink-0" size={18} aria-hidden="true" />
		{/if}
		<div>
			<p class="font-semibold">{title}</p>
			<p class="mt-1 text-sm {tone === 'muted' ? 'text-muted-foreground' : ''}">{text}</p>
		</div>
	</div>
{/snippet}

<article
	class="overflow-hidden rounded-xl border shadow-xs {expired
		? 'border-dashed bg-muted/40 text-muted-foreground'
		: 'bg-card'}"
	aria-labelledby={titleId}
	data-course-state={enrollment.courseState}
>
	<header class="flex flex-wrap items-start justify-between gap-3 border-b px-5 py-4">
		<div class="min-w-0">
			<div class="flex flex-wrap items-center gap-2">
				<h3 id={titleId} class="text-base leading-snug font-semibold">
					{enrollment.productTitle ?? 'Corso senza titolo'}
				</h3>
				{#if expired}
					<Badge variant="secondary">Scaduto · disabilitato</Badge>
				{:else}
					<Badge variant="positive">Attivo</Badge>
				{/if}
				{#if nonContiguous}
					<Badge variant="outline">
						<CalendarDays aria-hidden="true" /> Date non contigue
					</Badge>
				{/if}
			</div>
			{#if enrollment.variantTitle}
				<p class="mt-1 text-sm text-muted-foreground">{enrollment.variantTitle}</p>
			{/if}
		</div>
		{#if enrollment.orderName}
			<div class="shrink-0 text-right">
				<div class="text-[11px] font-medium tracking-wide text-muted-foreground uppercase">
					Ordine
				</div>
				<div class="font-mono text-xs">{enrollment.orderName}</div>
			</div>
		{/if}
	</header>

	<div class="grid gap-5 p-5 lg:grid-cols-[minmax(0,1fr)_minmax(18rem,0.7fr)]">
		<div class="space-y-4">
			<div class="grid grid-cols-2 gap-3">
				<div class="rounded-lg border border-blue-200 bg-blue-50 p-4">
					<div
						class="flex items-center gap-2 text-xs font-semibold tracking-wide text-blue-800 uppercase"
					>
						<Clock size={15} aria-hidden="true" /> Ore presenza
					</div>
					<div class="mt-2 text-2xl font-bold text-blue-950">{summary?.totalLabel ?? '—'}</div>
					<p class="mt-1 text-xs text-blue-800/80">
						{pluralize(summary?.validSessions ?? 0, 'sessione valida', 'sessioni valide')}
					</p>
				</div>

				<div class="rounded-lg border bg-muted/40 p-4">
					<div
						class="flex items-center gap-2 text-xs font-semibold tracking-wide text-muted-foreground uppercase"
					>
						<CalendarDays size={15} aria-hidden="true" /> Durata corso
					</div>
					<div class="mt-2 text-2xl font-bold">
						{formatCourseDuration(enrollment.courseDurationDays)}
					</div>
					<p class="mt-1 text-xs text-muted-foreground">Durata prevista a calendario</p>
				</div>
			</div>

			<dl class="grid gap-3 rounded-lg border p-4 text-sm sm:grid-cols-2">
				<div>
					<dt class="text-xs font-medium text-muted-foreground">Periodo del corso</dt>
					<dd class="mt-1 font-medium">
						{formatDateIT(enrollment.startDate) || '—'} → {formatDateIT(enrollment.endDate) || '—'}
					</dd>
					{#if nonContiguous}
						<dd class="mt-1 text-xs text-muted-foreground">
							Corso a date non contigue: presenze solo nelle giornate indicate
						</dd>
					{/if}
				</div>
				<div>
					<dt class="text-xs font-medium text-muted-foreground">Ultima sessione valida</dt>
					<dd class="mt-1 font-medium">
						{lastSession ? formatDateIT(lastSession.exitAt) : 'Nessuna sessione'}
					</dd>
				</div>
				{#if nonContiguous}
					<div class="sm:col-span-2">
						<dt id={scheduleDaysId} class="text-xs font-medium text-muted-foreground">
							Giornate del corso ({scheduleDays.length})
						</dt>
						<dd class="mt-2">
							{#if scheduleDays.length > 0}
								<ul class="flex flex-wrap gap-1.5" aria-labelledby={scheduleDaysId}>
									{#each scheduleDays as day (day)}
										<li
											class="rounded-md border bg-muted/40 px-2 py-0.5 font-mono text-xs font-medium tabular-nums"
										>
											<time datetime={day}>{formatDateIT(day)}</time>
										</li>
									{/each}
								</ul>
							{:else}
								<span class="font-medium">Nessuna giornata registrata</span>
							{/if}
						</dd>
					</div>
				{/if}
			</dl>
		</div>

		<div class="flex flex-col rounded-lg border p-4">
			<div class="text-xs font-semibold tracking-wide text-muted-foreground uppercase">
				Stato presenze
			</div>

			{#if !summary?.canCalculate}
				{@render notice(
					'warning',
					'Calcolo ore non disponibile',
					'Completa il periodo del corso per attribuire correttamente le presenze.'
				)}
			{:else if resolvableIssues > 0}
				{@render notice(
					'warning',
					pluralize(resolvableIssues, 'anomalia da risolvere', 'anomalie da risolvere'),
					'Una o più uscite mancanti rendono incompleto il totale.'
				)}
				<Button
					href={`/subscribers/${subscriberId}/attendance-anomalies/${enrollment.id}`}
					variant="warning"
					class="mt-3 w-full"
					data-tutorial-title="Risolvi anomalie presenze"
					data-tutorial-description="Apre le presenze incomplete di questo corso per inserire le uscite mancanti e aggiornare il totale delle ore."
				>
					Risolvi anomalie
				</Button>
			{:else if otherIssues > 0}
				{@render notice(
					'danger',
					pluralize(otherIssues, 'anomalia da verificare', 'anomalie da verificare'),
					'Alcune registrazioni non formano una coppia ingresso/uscita valida.'
				)}
			{:else if (summary?.validSessions ?? 0) > 0}
				{@render notice(
					'positive',
					'Presenze regolari',
					'Tutte le registrazioni risultano abbinate correttamente.'
				)}
			{:else}
				{@render notice(
					'muted',
					'In attesa di presenze',
					nonContiguous
						? 'Non risultano ancora sessioni valide nelle giornate del corso.'
						: 'Non risultano ancora sessioni valide nel periodo.'
				)}
			{/if}

			<p class="mt-auto pt-3 text-xs text-muted-foreground">
				{pluralize(summary?.eventCount ?? 0, 'registrazione acquisita', 'registrazioni acquisite')}
			</p>
		</div>
	</div>

	<footer class="border-t bg-muted/20 px-5 py-4">
		<form
			bind:this={endDateForm}
			method="POST"
			action="?/updateEnrollmentEndDate"
			use:enhance={({ formData, cancel }) => {
				if (!endDateConfirmed && enrollment.endDate) {
					proposedEndDate = String(formData.get('endDate') ?? '');
					confirmEndDateOpen = true;
					cancel();
				}
				endDateConfirmed = false;
			}}
			class="flex flex-wrap items-end gap-3"
		>
			<input type="hidden" name="enrollmentId" value={enrollment.id} />
			<label class="grid gap-1.5 text-sm font-medium">
				Data fine corso
				<DatePicker
					name="endDate"
					value={endDateValue}
					class="w-44"
					aria-label="Data fine corso"
					aria-invalid={Boolean(endDateError)}
					aria-describedby={endDateError ? errorId : undefined}
					data-tutorial="field.course-end"
				/>
			</label>
			<Button
				type="submit"
				size="sm"
				data-tutorial-title="Salva data fine corso"
				data-tutorial-description="Aggiorna la fine del periodo usato per attribuire le registrazioni e calcolare le ore di presenza di questo corso."
			>
				Salva data
			</Button>
			{#if !enrollment.endDate}
				<p class="flex items-center gap-1.5 pb-2 text-xs font-medium text-amber-700">
					<TriangleAlert size={14} aria-hidden="true" />
					Data fine corso non impostata
				</p>
			{/if}
			{#if endDateError}
				<p id={errorId} class="w-full text-xs text-red-600" role="alert">{endDateError}</p>
			{/if}
		</form>

		<div class="mt-4 border-t pt-3">
			<form
				method="POST"
				action="?/checkEnrollmentRemote"
				use:enhance={handleRemote('check')}
				class="flex flex-wrap items-center gap-2"
			>
				<input type="hidden" name="enrollmentId" value={enrollment.id} />
				<Button
					type="submit"
					variant="ghost"
					size="sm"
					disabled={remoteBusy !== null}
					aria-busy={remoteBusy === 'check'}
					data-tutorial-title="Verifica dati remoti"
					data-tutorial-description="Confronta i dati di questo corso (titolo, edizione, stato, date di inizio e fine, calendario e giornate) con quelli dell'API iscrizioni remota e mostra le eventuali differenze, senza modificare nulla."
				>
					{#if remoteBusy === 'check'}
						<LoaderCircle class="animate-spin" aria-hidden="true" />
					{:else}
						<RefreshCw aria-hidden="true" />
					{/if}
					Verifica remoto
				</Button>
				{#if remoteCheck && !remoteError}
					<span class="text-xs text-muted-foreground">Controllo delle {remoteCheckedAt}</span>
				{/if}
			</form>

			<div aria-live="polite">
				{#if remoteError}
					{@render notice('danger', 'Verifica non riuscita', remoteError)}
				{:else if remoteCheck?.status === 'in_sync'}
					{@render notice(
						'positive',
						'Dati allineati con il remoto',
						'I dati del corso coincidono con quelli dell’API iscrizioni.'
					)}
				{:else if remoteCheck?.status === 'different'}
					{@render notice(
						'warning',
						pluralize(
							remoteCheck.differences.length,
							'differenza con il remoto',
							'differenze con il remoto'
						),
						'I dati locali del corso non coincidono con quelli dell’API iscrizioni.'
					)}
					<dl class="mt-2 divide-y rounded-lg border text-sm">
						{#each remoteCheck.differences as difference (difference.field)}
							<div class="grid gap-1 px-3 py-2 sm:grid-cols-[10rem_1fr_1fr] sm:gap-3">
								<dt class="font-medium">{difference.label}</dt>
								<dd>
									<span class="text-xs text-muted-foreground">Locale:</span>
									{difference.local}
								</dd>
								<dd>
									<span class="text-xs text-muted-foreground">Remoto:</span>
									{difference.remote}
								</dd>
							</div>
						{/each}
					</dl>
					<form
						bind:this={alignForm}
						method="POST"
						action="?/alignEnrollmentRemote"
						use:enhance={handleRemote('align')}
						class="mt-3"
					>
						<input type="hidden" name="enrollmentId" value={enrollment.id} />
						<Button
							type="button"
							size="sm"
							disabled={remoteBusy !== null}
							aria-busy={remoteBusy === 'align'}
							onclick={() => (confirmAlignOpen = true)}
							data-tutorial-title="Allinea dal remoto"
							data-tutorial-description="Aggiorna questo corso con i dati dell'API iscrizioni remota, con le stesse regole del webhook: date, calendario, giornate del corso e date corso dell'iscritto. Le altre iscrizioni non vengono modificate."
						>
							{#if remoteBusy === 'align'}
								<LoaderCircle class="animate-spin" aria-hidden="true" />
							{/if}
							Allinea dal remoto
						</Button>
					</form>
				{:else if remoteCheck}
					{@render notice('danger', 'Verifica non riuscita', remoteCheck.message ?? '')}
				{/if}
			</div>
		</div>
	</footer>
</article>

<Dialog bind:open={confirmAlignOpen}>
	<DialogContent>
		<DialogHeader>
			<DialogTitle>Allineare il corso con i dati remoti?</DialogTitle>
		</DialogHeader>
		<p class="text-sm">
			I campi diversi verranno sostituiti con i valori dell’API iscrizioni. La modifica può cambiare
			l’attribuzione delle presenze e il calcolo delle ore del corso.
		</p>
		<DialogFooter>
			<Button
				variant="outline"
				onclick={() => (confirmAlignOpen = false)}
				data-tutorial-title="Annulla allineamento"
				data-tutorial-description="Chiude la conferma senza modificare i dati del corso."
				>Annulla</Button
			>
			<Button
				onclick={confirmAlign}
				data-tutorial-title="Conferma allineamento"
				data-tutorial-description="Aggiorna il corso con i dati remoti e registra l'operazione nel log di audit."
				>Allinea</Button
			>
		</DialogFooter>
	</DialogContent>
</Dialog>

<Dialog bind:open={confirmEndDateOpen}>
	<DialogContent>
		<DialogHeader>
			<DialogTitle>Confermare la modifica della data fine corso?</DialogTitle>
		</DialogHeader>
		<p class="text-sm">
			La data attuale è <strong>{formatDateIT(enrollment.endDate)}</strong>. La nuova data sarà
			<strong>{proposedEndDate ? formatDateIT(proposedEndDate) : 'non impostata'}</strong>.
		</p>
		<p class="text-sm text-muted-foreground">
			La modifica può cambiare l’attribuzione delle presenze e il calcolo delle ore del corso.
		</p>
		<DialogFooter>
			<Button
				variant="outline"
				onclick={() => (confirmEndDateOpen = false)}
				data-tutorial-title="Annulla modifica data fine corso"
				data-tutorial-description="Chiude la conferma senza salvare la nuova data fine corso."
				>Annulla</Button
			>
			<Button
				onclick={confirmEndDateChange}
				data-tutorial-title="Conferma data fine corso"
				data-tutorial-description="Salva la nuova data fine corso, aggiornando il periodo usato per attribuire le presenze e calcolare le ore."
				>Conferma e salva</Button
			>
		</DialogFooter>
	</DialogContent>
</Dialog>
