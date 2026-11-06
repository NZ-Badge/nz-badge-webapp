/**
 * Verifica di un'iscrizione locale rispetto all'API iscrizioni remota
 * (`GET {apiUrl}/api/v1/enrollments/{id}`) e allineamento della sola riga dal remoto.
 */
import { and, eq } from 'drizzle-orm';
import { db } from '$lib/db';
import { enrollments } from '$lib/db/schema';
import { createLogger } from '$lib/server/logger';
import { logAudit } from '$lib/services/audit';
import { loadScheduleDays } from '$lib/services/enrollment-schedule';
import {
	buildFlatTarget,
	buildParticipantTarget,
	EnrollmentApiTimeoutError,
	getEnrollmentApiConfig,
	requestEnrollmentApi,
	upsertEnrollmentTarget,
	type ApiEnrollment,
	type EnrollmentTarget
} from '$lib/services/enrollments';
import { formatDateIT } from '$lib/utils/date';

const log = createLogger('enrollment-remote-check');

export type RemoteCheckStatus = 'in_sync' | 'different' | 'not_found' | 'not_configured' | 'error';

export interface RemoteDifference {
	field: string;
	label: string;
	local: string;
	remote: string;
}

export interface RemoteCheckResult {
	status: RemoteCheckStatus;
	message?: string;
	differences: RemoteDifference[];
	checkedAt: string;
}

export class EnrollmentRemoteCheckError extends Error {
	constructor(
		message: string,
		public readonly code: 'ENROLLMENT_NOT_FOUND'
	) {
		super(message);
		this.name = 'EnrollmentRemoteCheckError';
	}
}

/** Riga locale con i soli campi del corso confrontati con il remoto. */
export interface LocalEnrollmentCourse {
	id: number;
	externalId: string;
	productTitle: string | null;
	variantTitle: string | null;
	enrollmentTypeName: string | null;
	courseDurationDays: number | null;
	status: string;
	startDate: Date | string | null;
	endDate: Date | string | null;
	scheduleMode: string;
	scheduleDays: string[];
}

const SCHEDULE_MODE_LABELS: Record<string, string> = {
	CONTIGUOUS: 'Date contigue',
	NON_CONTIGUOUS: 'Date non contigue',
	NON_CONTIGUOUS_CUSTOM: 'Date non contigue (personalizzate)'
};

function dateKey(value: Date | string | null | undefined): string | null {
	if (!value) return null;
	return typeof value === 'string' ? value.slice(0, 10) : value.toISOString().slice(0, 10);
}

function show(value: string | number | null | undefined): string {
	return value === null || value === undefined || value === '' ? '—' : String(value);
}

function showDate(key: string | null): string {
	return key ? formatDateIT(key) : '—';
}

function showDays(days: string[]): string {
	return days.length > 0 ? days.map((day) => formatDateIT(day)).join(', ') : '—';
}

/**
 * Differenze tra i dati del corso locali e il target costruito dal payload remoto. Segue le
 * regole dell'ingestione: un `endDate` remoto nullo conserva la fine salvata e uno
 * `scheduleMode` assente lascia invariato il calendario, quindi non sono differenze.
 */
export function diffEnrollmentWithRemote(
	local: LocalEnrollmentCourse,
	target: EnrollmentTarget
): RemoteDifference[] {
	const remote = target.enrollment;
	const differences: RemoteDifference[] = [];
	const add = (field: string, label: string, localValue: string, remoteValue: string) => {
		if (localValue !== remoteValue) {
			differences.push({ field, label, local: localValue, remote: remoteValue });
		}
	};

	add('productTitle', 'Corso', show(local.productTitle), show(remote.productTitle));
	add('variantTitle', 'Edizione', show(local.variantTitle), show(remote.variantTitle));
	add(
		'enrollmentTypeName',
		'Tipo iscrizione',
		show(local.enrollmentTypeName),
		show(remote.enrollmentTypeName)
	);
	add(
		'courseDurationDays',
		'Durata (giorni)',
		show(local.courseDurationDays),
		show(remote.courseDurationDays)
	);
	add('status', 'Stato', show(local.status), show(remote.status));
	add(
		'startDate',
		'Data inizio',
		showDate(dateKey(local.startDate)),
		showDate(dateKey(remote.startDate))
	);
	const remoteEnd = dateKey(remote.endDate);
	if (remoteEnd !== null) {
		add('endDate', 'Data fine', showDate(dateKey(local.endDate)), showDate(remoteEnd));
	}

	if (target.schedule) {
		add(
			'scheduleMode',
			'Calendario',
			SCHEDULE_MODE_LABELS[local.scheduleMode] ?? local.scheduleMode,
			SCHEDULE_MODE_LABELS[target.schedule.mode] ?? target.schedule.mode
		);
		const localDays = local.scheduleMode === 'CONTIGUOUS' ? [] : local.scheduleDays;
		add('scheduleDays', 'Giornate del corso', showDays(localDays), showDays(target.schedule.days));
	}

	return differences;
}

/** Id remoti da provare: per le righe dei partecipanti (`<id>_<index>`) prima il prefisso. */
export function remoteIdCandidates(externalId: string): string[] {
	const participant = /^(.+)_(\d+)$/.exec(externalId);
	return participant ? [participant[1], externalId] : [externalId];
}

function buildTargets(item: ApiEnrollment): EnrollmentTarget[] {
	const participants = item.participants ?? [];
	return participants.length > 0
		? participants.map((participant) => buildParticipantTarget(item, participant))
		: [buildFlatTarget(item)];
}

type RemoteLookup =
	| { status: 'found'; target: EnrollmentTarget }
	| { status: 'not_found' | 'not_configured' }
	| { status: 'error'; message: string };

class RemoteHttpError extends Error {
	constructor(public readonly status: number) {
		super(`HTTP ${status}`);
	}
}

class InvalidRemoteDataError extends Error {}

async function fetchRemoteEnrollment(
	apiUrl: string,
	apiKey: string,
	remoteId: string
): Promise<ApiEnrollment | null> {
	const url = new URL(`${apiUrl}/api/v1/enrollments/${encodeURIComponent(remoteId)}`);
	const response = await requestEnrollmentApi(url, apiKey);
	if (response.status === 404) return null;
	if (!response.ok) throw new RemoteHttpError(response.status);
	const body = (await response.json()) as { data?: ApiEnrollment };
	return body.data ?? null;
}

/** Cerca sul remoto l'iscrizione che genera esattamente la riga locale `externalId`. */
export async function findRemoteTarget(externalId: string): Promise<RemoteLookup> {
	const { url: apiUrl, key: apiKey } = await getEnrollmentApiConfig();
	if (!apiUrl || !apiKey) return { status: 'not_configured' };

	try {
		for (const remoteId of remoteIdCandidates(externalId)) {
			const item = await fetchRemoteEnrollment(apiUrl, apiKey, remoteId);
			if (!item) continue;
			let targets: EnrollmentTarget[];
			try {
				targets = buildTargets(item);
			} catch {
				throw new InvalidRemoteDataError();
			}
			const target = targets.find((t) => t.externalId === externalId);
			if (target) return { status: 'found', target };
		}
		return { status: 'not_found' };
	} catch (err) {
		if (err instanceof InvalidRemoteDataError) {
			return { status: 'error', message: 'I dati remoti di questa iscrizione non sono validi' };
		}
		if (err instanceof EnrollmentApiTimeoutError) {
			return { status: 'error', message: err.message };
		}
		if (err instanceof RemoteHttpError) {
			log.warn('Remote enrollment request failed', { status: err.status });
			return {
				status: 'error',
				message:
					err.status === 401 || err.status === 403
						? 'Autenticazione API iscrizioni non riuscita: verifica la API key'
						: `Errore dell'API iscrizioni (HTTP ${err.status})`
			};
		}
		log.error('Remote enrollment check failed', { err });
		return { status: 'error', message: 'Impossibile verificare i dati remoti' };
	}
}

async function loadLocalCourse(
	subscriberId: number,
	enrollmentId: number
): Promise<LocalEnrollmentCourse> {
	const [row] = await db
		.select({
			id: enrollments.id,
			externalId: enrollments.externalId,
			productTitle: enrollments.productTitle,
			variantTitle: enrollments.variantTitle,
			enrollmentTypeName: enrollments.enrollmentTypeName,
			courseDurationDays: enrollments.courseDurationDays,
			status: enrollments.status,
			startDate: enrollments.startDate,
			endDate: enrollments.endDate,
			scheduleMode: enrollments.scheduleMode
		})
		.from(enrollments)
		.where(and(eq(enrollments.id, enrollmentId), eq(enrollments.subscriberId, subscriberId)))
		.limit(1);

	if (!row) throw new EnrollmentRemoteCheckError('Iscrizione non trovata', 'ENROLLMENT_NOT_FOUND');

	const scheduleDays =
		row.scheduleMode === 'CONTIGUOUS' ? [] : ((await loadScheduleDays([row.id])).get(row.id) ?? []);
	return { ...row, scheduleDays };
}

const LOOKUP_MESSAGES = {
	not_found: "L'iscrizione non esiste sul sistema remoto o è stata spostata nel cestino",
	not_configured: 'URL e API key iscrizioni non sono configurati nelle impostazioni'
} as const;

/** Confronta i dati del corso locali con quelli remoti, senza modificare nulla. */
export async function checkEnrollmentRemote(
	subscriberId: number,
	enrollmentId: number
): Promise<RemoteCheckResult> {
	const local = await loadLocalCourse(subscriberId, enrollmentId);
	const lookup = await findRemoteTarget(local.externalId);
	const checkedAt = new Date().toISOString();

	if (lookup.status !== 'found') {
		return {
			status: lookup.status,
			message: lookup.status === 'error' ? lookup.message : LOOKUP_MESSAGES[lookup.status],
			differences: [],
			checkedAt
		};
	}

	const differences = diffEnrollmentWithRemote(local, lookup.target);
	return { status: differences.length > 0 ? 'different' : 'in_sync', differences, checkedAt };
}

/**
 * Riallinea la sola riga indicata con i dati remoti (stesse regole del webhook) e registra
 * l'operazione in `audit_log`. Rilegge sempre il remoto: non usa dati inviati dal client.
 */
export async function alignEnrollmentFromRemote(options: {
	subscriberId: number;
	enrollmentId: number;
	userId: number;
	ipAddress?: string;
	userAgent?: string;
}): Promise<RemoteCheckResult> {
	const local = await loadLocalCourse(options.subscriberId, options.enrollmentId);
	const lookup = await findRemoteTarget(local.externalId);
	const checkedAt = new Date().toISOString();

	if (lookup.status !== 'found') {
		return {
			status: lookup.status,
			message: lookup.status === 'error' ? lookup.message : LOOKUP_MESSAGES[lookup.status],
			differences: [],
			checkedAt
		};
	}

	const differences = diffEnrollmentWithRemote(local, lookup.target);
	if (differences.length === 0) return { status: 'in_sync', differences, checkedAt };

	await upsertEnrollmentTarget(lookup.target);
	await logAudit({
		userId: options.userId,
		action: 'UPDATE',
		entityType: 'enrollment',
		entityId: local.id,
		dataBefore: Object.fromEntries(differences.map((d) => [d.field, d.local])),
		dataAfter: Object.fromEntries(differences.map((d) => [d.field, d.remote])),
		metadata: { source: 'remote_enrollment_align', subscriberId: options.subscriberId },
		ipAddress: options.ipAddress,
		userAgent: options.userAgent
	});

	// Re-diff the saved row against the same remote data (no second remote call).
	const remaining = diffEnrollmentWithRemote(
		await loadLocalCourse(options.subscriberId, options.enrollmentId),
		lookup.target
	);
	return {
		status: remaining.length > 0 ? 'different' : 'in_sync',
		differences: remaining,
		checkedAt
	};
}
