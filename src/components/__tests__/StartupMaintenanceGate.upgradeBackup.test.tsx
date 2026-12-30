import { exit } from '@tauri-apps/plugin-process';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '../../test/testUtils';
import { getDb } from '../../services/db/connection';
import { UpgradeBackupError } from '../../services/db/upgradeBackupError';
import { StartupMaintenanceGate } from '../StartupMaintenanceGate';

vi.mock('../../services/db/connection', () => ({ getDb: vi.fn() }));
vi.mock('../../services/runtime', () => ({ isBrowserMockMode: () => false }));
vi.mock('@tauri-apps/plugin-process', () => ({ exit: vi.fn() }));

const opened = {} as Awaited<ReturnType<typeof getDb>>;
const NO_SPACE = 'Not enough free disk space: 13.9 GB is needed and 5.0 GB is free.';

const renderGate = () =>
    render(
        <StartupMaintenanceGate>
            <div>Library ready</div>
        </StartupMaintenanceGate>
    );

// Upgrading without a copy removes the way back to the earlier version, so only the user may choose it.
describe('StartupMaintenanceGate when the backup before an upgrade fails', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        vi.spyOn(console, 'error').mockImplementation(() => undefined);
        vi.mocked(exit).mockResolvedValue(undefined);
        vi.mocked(getDb).mockRejectedValueOnce(new UpgradeBackupError(NO_SPACE)).mockResolvedValue(opened);
    });

    it('says why and waits for the user', async () => {
        renderGate();

        expect((await screen.findByRole('alert')).textContent).toBe(NO_SPACE);
        expect(screen.getByRole('heading', { name: 'Your library could not be backed up' })).toBeTruthy();
        expect(screen.queryByText('Library ready')).toBeNull();
        expect(screen.queryByText('Database startup failed')).toBeNull();
        expect(getDb).toHaveBeenCalledTimes(1);
        expect(getDb).toHaveBeenLastCalledWith(expect.objectContaining({ withoutUpgradeBackup: false }));
    });

    it('tries the backup again', async () => {
        renderGate();
        fireEvent.click(await screen.findByRole('button', { name: 'Try again' }));

        expect(await screen.findByText('Library ready')).toBeTruthy();
        expect(getDb).toHaveBeenCalledTimes(2);
        expect(getDb).toHaveBeenLastCalledWith(expect.objectContaining({ withoutUpgradeBackup: false }));
        expect(screen.queryByRole('alert')).toBeNull();
    });

    it('asks again when the second try fails too', async () => {
        vi.mocked(getDb)
            .mockReset()
            .mockRejectedValueOnce(new UpgradeBackupError(NO_SPACE))
            .mockRejectedValueOnce(new UpgradeBackupError('The library is still in use.'));
        renderGate();
        fireEvent.click(await screen.findByRole('button', { name: 'Try again' }));

        await waitFor(() => expect(screen.getByRole('alert').textContent).toBe('The library is still in use.'));
    });

    it('upgrades without a backup only after the user chose that', async () => {
        renderGate();
        fireEvent.click(await screen.findByRole('button', { name: 'Update without a backup' }));

        expect(await screen.findByText('Library ready')).toBeTruthy();
        expect(getDb).toHaveBeenLastCalledWith(expect.objectContaining({ withoutUpgradeBackup: true }));
    });

    it('closes Ambit and leaves the library alone', async () => {
        renderGate();
        fireEvent.click(await screen.findByRole('button', { name: 'Close Ambit' }));

        expect(exit).toHaveBeenCalledWith(0);
        expect(getDb).toHaveBeenCalledTimes(1);
    });
});
