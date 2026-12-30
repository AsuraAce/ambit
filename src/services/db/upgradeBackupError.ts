/** The copy made before an upgrade failed, so the library was not upgraded or opened. */
export class UpgradeBackupError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'UpgradeBackupError';
    }
}
