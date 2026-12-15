import { db } from '$lib/db';
import { deviceRegistry } from '$lib/db/schema';
import { eq, desc, like, or } from 'drizzle-orm';
import { fail } from '@sveltejs/kit';
import crypto from 'crypto';
import type { PageServerLoad, Actions } from './$types';
import { hashDeviceToken, requireAdmin, requirePageAdmin } from '$lib/services/auth';
import { parsePagination } from '$lib/utils/pagination';
import { createLogger } from '$lib/server/logger';
import { z } from 'zod';

const log = createLogger('devices');

const ITEMS_PER_PAGE = 20;

/** Token casuale sicuro (48 caratteri URL-safe) e relativo hash da salvare. */
function generateDeviceToken(): { token: string; tokenHash: string } {
	const token = crypto.randomBytes(36).toString('base64url').slice(0, 48);
	// Token casuale ad alta entropia: SHA-256 è sufficiente, niente hash lento.
	return { token, tokenHash: hashDeviceToken(token) };
}

const regenerateTokenSchema = z.object({ id: z.coerce.number().int().positive() });

export const load: PageServerLoad = async ({ url, locals }) => {
	// Only admin can access device management
	await requirePageAdmin(locals);

	const { page, offset } = parsePagination(url, ITEMS_PER_PAGE);
	const q = url.searchParams.get('q')?.trim() ?? '';

	// Build query with conditional where
	const whereClause = q
		? or(like(deviceRegistry.deviceId, `%${q}%`), like(deviceRegistry.location ?? '', `%${q}%`))
		: undefined;

	const allDevices = await db
		.select()
		.from(deviceRegistry)
		.where(whereClause)
		.orderBy(desc(deviceRegistry.createdAt));

	// Pagination
	const total = allDevices.length;
	const totalPages = Math.ceil(total / ITEMS_PER_PAGE);
	const devices = allDevices.slice(offset, offset + ITEMS_PER_PAGE);

	// Elenco completo (non paginato) dei reader, per il configuratore USB.
	const readers = allDevices
		.filter((device) => device.deviceType === 'reader')
		.map((device) => ({ id: device.id, deviceId: device.deviceId, location: device.location }))
		.sort((a, b) => a.deviceId.localeCompare(b.deviceId));

	return {
		devices,
		readers,
		page,
		totalPages,
		total,
		q
	};
};

export const actions: Actions = {
	create: async ({ request, locals }) => {
		// Verify admin
		try {
			const user = await locals.verifyStaffOrAdmin();
			requireAdmin(user);
		} catch {
			return fail(401, { action: 'create', error: 'Non autorizzato' });
		}

		const formData = await request.formData();
		const deviceId = formData.get('deviceId')?.toString().trim();
		const deviceType = formData.get('deviceType')?.toString() as 'reader' | 'writer';
		const location = formData.get('location')?.toString().trim() ?? '';

		// Validation
		if (!deviceId) {
			return fail(400, { action: 'create', error: 'L’ID lettore è obbligatorio' });
		}
		if (!/^[a-zA-Z0-9_-]+$/.test(deviceId)) {
			return fail(400, {
				action: 'create',
				error: 'L’ID lettore può contenere solo lettere, numeri, underscore e trattini'
			});
		}
		if (!deviceType || (deviceType !== 'reader' && deviceType !== 'writer')) {
			return fail(400, {
				action: 'create',
				error: 'Il tipo lettore deve essere reader o writer'
			});
		}

		try {
			const { token, tokenHash } = generateDeviceToken();

			// Check if device already exists
			const existing = await db
				.select()
				.from(deviceRegistry)
				.where(eq(deviceRegistry.deviceId, deviceId))
				.limit(1);

			if (existing.length > 0) {
				return fail(400, { action: 'create', error: 'L’ID lettore esiste già' });
			}

			// Insert into database
			await db.insert(deviceRegistry).values({
				deviceId,
				deviceType,
				location: location || null,
				tokenHash,
				active: true
			});

			// Return the token (shown only once!)
			return {
				action: 'create',
				success: true,
				deviceId,
				token,
				message: 'Lettore registrato. Copia ora il token: non verrà più mostrato.'
			};
		} catch (err) {
			log.error('Failed to create device', { err });
			return fail(500, { action: 'create', error: 'Impossibile registrare il lettore' });
		}
	},

	update: async ({ request, locals }) => {
		// Verify admin
		try {
			const user = await locals.verifyStaffOrAdmin();
			requireAdmin(user);
		} catch {
			return fail(401, { action: 'update', error: 'Non autorizzato' });
		}

		const formData = await request.formData();
		const id = parseInt(formData.get('id')?.toString() ?? '', 10);
		const location = formData.get('location')?.toString().trim() ?? '';
		const active = formData.get('active')?.toString() === 'true';

		if (isNaN(id)) {
			return fail(400, { action: 'update', error: 'ID lettore non valido' });
		}

		try {
			await db
				.update(deviceRegistry)
				.set({
					location: location || null,
					active
				})
				.where(eq(deviceRegistry.id, id));

			return { action: 'update', success: true };
		} catch (err) {
			log.error('Failed to update device', { err });
			return fail(500, { action: 'update', error: 'Impossibile aggiornare il lettore' });
		}
	},

	/**
	 * Genera un nuovo token per un reader esistente e lo restituisce una sola volta, perché il
	 * browser lo invii al lettore con `server set`. Il token precedente smette subito di valere.
	 */
	regenerateToken: async ({ request, locals }) => {
		try {
			const user = await locals.verifyStaffOrAdmin();
			requireAdmin(user);
		} catch {
			return fail(401, { action: 'regenerateToken', error: 'Non autorizzato' });
		}

		const parsed = regenerateTokenSchema.safeParse(Object.fromEntries(await request.formData()));
		if (!parsed.success) {
			return fail(400, { action: 'regenerateToken', error: 'Lettore non valido' });
		}

		try {
			const [device] = await db
				.select({ deviceId: deviceRegistry.deviceId, deviceType: deviceRegistry.deviceType })
				.from(deviceRegistry)
				.where(eq(deviceRegistry.id, parsed.data.id))
				.limit(1);

			if (!device) {
				return fail(404, { action: 'regenerateToken', error: 'Lettore non trovato' });
			}
			if (device.deviceType !== 'reader') {
				return fail(400, {
					action: 'regenerateToken',
					error: 'Il token si può rigenerare qui solo per i lettori presenze (reader)'
				});
			}

			const { token, tokenHash } = generateDeviceToken();
			await db
				.update(deviceRegistry)
				.set({ tokenHash })
				.where(eq(deviceRegistry.id, parsed.data.id));

			log.info('Device token regenerated', { deviceId: device.deviceId });
			return { action: 'regenerateToken', success: true, deviceId: device.deviceId, token };
		} catch (err) {
			log.error('Failed to regenerate device token', { err });
			return fail(500, {
				action: 'regenerateToken',
				error: 'Impossibile rigenerare il token'
			});
		}
	},

	delete: async ({ request, locals }) => {
		// Verify admin
		try {
			const user = await locals.verifyStaffOrAdmin();
			requireAdmin(user);
		} catch {
			return fail(401, { action: 'delete', error: 'Non autorizzato' });
		}

		const formData = await request.formData();
		const id = parseInt(formData.get('id')?.toString() ?? '', 10);

		if (isNaN(id)) {
			return fail(400, { action: 'delete', error: 'ID lettore non valido' });
		}

		try {
			await db.delete(deviceRegistry).where(eq(deviceRegistry.id, id));
			return { action: 'delete', success: true };
		} catch (err) {
			log.error('Failed to delete device', { err });
			return fail(500, { action: 'delete', error: 'Impossibile eliminare il lettore' });
		}
	}
};
