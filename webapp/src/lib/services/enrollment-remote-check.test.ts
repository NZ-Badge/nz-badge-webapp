import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
	localRows: [] as Record<string, unknown>[],
	scheduleDays: new Map<number, string[]>(),
	apiConfig: { url: 'https://remote.test', key: 'api-key' } as {
		url: string | null;
		key: string | null;
	},
	upsertEnrollmentTarget: vi.fn(async () => undefined),
	logAudit: vi.fn(async () => undefined)
}));

vi.mock('$lib/db', () => ({
	db: {
		select: vi.fn(() => ({
			from: () => ({
				where: () => ({
					limit: async () => {
						const row = mocks.localRows.shift();
						return row ? [row] : [];
					}
				})
			})
		}))
	}
}));
vi.mock('$lib/services/settings', () => ({
	getSetting: vi.fn(),
	setSettings: vi.fn(),
	getSettings: vi.fn()
}));
vi.mock('$lib/services/enrollments', async (importOriginal) => ({
	...(await importOriginal<typeof import('$lib/services/enrollments')>()),
	getEnrollmentApiConfig: vi.fn(async () => mocks.apiConfig),
	upsertEnrollmentTarget: mocks.upsertEnrollmentTarget
}));
vi.mock('$lib/services/enrollment-schedule', async (importOriginal) => ({
	...(await importOriginal<typeof import('$lib/services/enrollment-schedule')>()),
	loadScheduleDays: vi.fn(async (ids: number[]) => {
		const result = new Map<number, string[]>();
		for (const id of ids)
			if (mocks.scheduleDays.has(id)) result.set(id, mocks.scheduleDays.get(id)!);
		return result;
	})
}));
vi.mock('$lib/services/audit', () => ({ logAudit: mocks.logAudit }));

import {
	alignEnrollmentFromRemote,
	checkEnrollmentRemote,
	EnrollmentRemoteCheckError,
	remoteIdCandidates
} from './enrollment-remote-check';
import type { ApiEnrollment } from './enrollments';

function remoteEnrollment(overrides: Partial<ApiEnrollment> = {}): ApiEnrollment {
	return {
		id: 'enr_123',
		orderId: 'order-1',
		orderName: '#1001',
		lineItemId: 'line-1',
		productId: 'prod-1',
		variantId: 'var-1',
		productTitle: 'Corso base',
		variantTitle: 'Giugno 2026',
		quantity: 1,
		customerEmail: 'buyer@example.com',
		customerDisplayName: 'Mario Rossi',
		participants: [
			{ index: 1, firstName: 'Mario', lastName: 'Rossi', email: 'mario@example.com', phone: null }
		],
		firstName: null,
		lastName: null,
		phone: null,
		fiscalCode: null,
		vatNumber: null,
		courseClass: null,
		enrollmentType: { id: 4, name: 'Base', courseClass: 'A', courseType: 'full', duration: 5 },
		preferredDate: '2026-06-15',
		endDate: '2026-06-19',
		notes: null,
		submittedAt: null,
		status: 'COMPLETED',
		createdAt: '2026-05-01T10:00:00.000Z',
		updatedAt: '2026-05-02T10:00:00.000Z',
		...overrides
	};
}

function localRow(overrides: Record<string, unknown> = {}) {
	return {
		id: 7,
		externalId: 'enr_123_1',
		productTitle: 'Corso base',
		variantTitle: 'Giugno 2026',
		enrollmentTypeName: 'Base',
		courseDurationDays: 5,
		status: 'COMPLETED',
		startDate: new Date('2026-06-15'),
		endDate: new Date('2026-06-19'),
		scheduleMode: 'CONTIGUOUS',
		...overrides
	};
}

const fetchMock = vi.fn();

function respondWith(byId: Record<string, ApiEnrollment | number>) {
	fetchMock.mockImplementation(async (url: string) => {
		const id = decodeURIComponent(url.split('/').pop() ?? '');
		const value = byId[id] ?? 404;
		return typeof value === 'number'
			? new Response('{}', { status: value })
			: new Response(JSON.stringify({ data: value }), { status: 200 });
	});
}

beforeEach(() => {
	vi.clearAllMocks();
	mocks.localRows = [];
	mocks.scheduleDays = new Map();
	mocks.apiConfig = { url: 'https://remote.test', key: 'api-key' };
	vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => vi.unstubAllGlobals());

describe('remoteIdCandidates', () => {
	it('tries the enrollment id of a participant row first', () => {
		expect(remoteIdCandidates('enr_123_2')).toEqual(['enr_123', 'enr_123_2']);
		expect(remoteIdCandidates('enr_abc')).toEqual(['enr_abc']);
	});
});

describe('checkEnrollmentRemote', () => {
	it('reports a course in sync, calling the detail endpoint with the bearer key', async () => {
		mocks.localRows.push(localRow());
		respondWith({ enr_123: remoteEnrollment() });

		const result = await checkEnrollmentRemote(42, 7);

		expect(result).toMatchObject({ status: 'in_sync', differences: [] });
		expect(fetchMock).toHaveBeenCalledWith(
			'https://remote.test/api/v1/enrollments/enr_123',
			expect.objectContaining({ headers: { Authorization: 'Bearer api-key' } })
		);
	});

	it('lists course differences, including a switch to a non-contiguous calendar', async () => {
		mocks.localRows.push(localRow());
		respondWith({
			enr_123: remoteEnrollment({
				variantTitle: 'Luglio 2026',
				preferredDate: null,
				endDate: null,
				scheduleMode: 'NON_CONTIGUOUS',
				scheduleDays: [{ date: '2026-06-16' }, { date: '2026-06-23' }]
			})
		});

		const result = await checkEnrollmentRemote(42, 7);

		expect(result.status).toBe('different');
		expect(result.differences).toEqual([
			{ field: 'variantTitle', label: 'Edizione', local: 'Giugno 2026', remote: 'Luglio 2026' },
			{ field: 'startDate', label: 'Data inizio', local: '15/06/2026', remote: '16/06/2026' },
			{ field: 'endDate', label: 'Data fine', local: '19/06/2026', remote: '23/06/2026' },
			{
				field: 'scheduleMode',
				label: 'Calendario',
				local: 'Date contigue',
				remote: 'Date non contigue'
			},
			{
				field: 'scheduleDays',
				label: 'Giornate del corso',
				local: '—',
				remote: '16/06/2026, 23/06/2026'
			}
		]);
	});

	it('compares the stored course days of a non-contiguous course', async () => {
		mocks.localRows.push(
			localRow({ scheduleMode: 'NON_CONTIGUOUS', endDate: new Date('2026-06-22') })
		);
		mocks.scheduleDays.set(7, ['2026-06-15', '2026-06-22']);
		respondWith({
			enr_123: remoteEnrollment({
				endDate: '2026-06-22',
				scheduleMode: 'NON_CONTIGUOUS',
				scheduleDays: [{ date: '2026-06-15' }, { date: '2026-06-22' }]
			})
		});

		expect(await checkEnrollmentRemote(42, 7)).toMatchObject({ status: 'in_sync' });
	});

	it('ignores a missing remote end date and a missing schedule mode', async () => {
		mocks.localRows.push(localRow());
		respondWith({ enr_123: remoteEnrollment({ endDate: null }) });

		expect(await checkEnrollmentRemote(42, 7)).toMatchObject({ status: 'in_sync' });
	});

	it('matches flat enrollments whose id contains underscores', async () => {
		mocks.localRows.push(localRow({ externalId: 'enr_9' }));
		respondWith({
			enr_9: remoteEnrollment({
				id: 'enr_9',
				participants: [],
				firstName: 'Mario',
				lastName: 'Rossi'
			})
		});

		expect(await checkEnrollmentRemote(42, 7)).toMatchObject({ status: 'in_sync' });
		expect(fetchMock).toHaveBeenCalledTimes(2);
	});

	it('reports a missing or trashed remote enrollment', async () => {
		mocks.localRows.push(localRow());
		respondWith({});

		expect(await checkEnrollmentRemote(42, 7)).toMatchObject({
			status: 'not_found',
			differences: []
		});
	});

	it('does not accept a remote enrollment without the same participant', async () => {
		mocks.localRows.push(localRow({ externalId: 'enr_123_3' }));
		respondWith({ enr_123: remoteEnrollment() });

		expect(await checkEnrollmentRemote(42, 7)).toMatchObject({ status: 'not_found' });
	});

	it('reports authentication errors without internal details', async () => {
		mocks.localRows.push(localRow());
		respondWith({ enr_123: 401 });

		const result = await checkEnrollmentRemote(42, 7);
		expect(result.status).toBe('error');
		expect(result.message).toContain('API key');
		expect(result.message).not.toContain('api-key');
	});

	it('reports timeouts', async () => {
		mocks.localRows.push(localRow());
		fetchMock.mockRejectedValue(Object.assign(new Error('aborted'), { name: 'TimeoutError' }));

		expect(await checkEnrollmentRemote(42, 7)).toMatchObject({
			status: 'error',
			message: expect.stringContaining('Timeout')
		});
	});

	it('reports a missing API configuration without calling the remote', async () => {
		mocks.localRows.push(localRow());
		mocks.apiConfig = { url: null, key: null };

		expect(await checkEnrollmentRemote(42, 7)).toMatchObject({ status: 'not_configured' });
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it('rejects an enrollment of another subscriber', async () => {
		await expect(checkEnrollmentRemote(42, 7)).rejects.toBeInstanceOf(EnrollmentRemoteCheckError);
	});
});

describe('alignEnrollmentFromRemote', () => {
	it('updates only the checked row and audits the changed fields', async () => {
		mocks.localRows.push(localRow(), localRow({ variantTitle: 'Luglio 2026' }));
		respondWith({
			enr_123: remoteEnrollment({
				participants: [
					remoteEnrollment().participants[0],
					{ index: 2, firstName: 'Luca', lastName: 'Bianchi', email: null, phone: null }
				],
				variantTitle: 'Luglio 2026'
			})
		});

		const result = await alignEnrollmentFromRemote({
			subscriberId: 42,
			enrollmentId: 7,
			userId: 3
		});

		expect(result).toMatchObject({ status: 'in_sync' });
		expect(mocks.upsertEnrollmentTarget).toHaveBeenCalledOnce();
		expect(mocks.upsertEnrollmentTarget).toHaveBeenCalledWith(
			expect.objectContaining({ externalId: 'enr_123_1' })
		);
		expect(mocks.logAudit).toHaveBeenCalledWith(
			expect.objectContaining({
				userId: 3,
				action: 'UPDATE',
				entityType: 'enrollment',
				entityId: 7,
				dataBefore: { variantTitle: 'Giugno 2026' },
				dataAfter: { variantTitle: 'Luglio 2026' }
			})
		);
	});

	it('does not write anything when the course is already in sync', async () => {
		mocks.localRows.push(localRow());
		respondWith({ enr_123: remoteEnrollment() });

		await alignEnrollmentFromRemote({ subscriberId: 42, enrollmentId: 7, userId: 3 });

		expect(mocks.upsertEnrollmentTarget).not.toHaveBeenCalled();
		expect(mocks.logAudit).not.toHaveBeenCalled();
	});
});
