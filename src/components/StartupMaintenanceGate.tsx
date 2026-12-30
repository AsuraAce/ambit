import * as React from 'react';
import { exit } from '@tauri-apps/plugin-process';
import { AlertCircle, Database } from 'lucide-react';
import { getDb, type StartupDbPhase } from '../services/db/connection';
import { UpgradeBackupError } from '../services/db/upgradeBackupError';
import { isBrowserMockMode } from '../services/runtime';
import { useDelayedBusyPresentation } from '../hooks/useDelayedBusyPresentation';
import { StartupPreparationCard } from './ui/StartupPreparationCard';
import { measureStartupPhase } from '../utils/startupDiagnostics';

interface StartupMaintenanceGateProps {
    children: React.ReactNode;
}

const MAINTENANCE_REVEAL_DELAY_MS = 700;
const MAINTENANCE_MIN_VISIBLE_MS = 500;

const STARTUP_PHASE_LABELS: Record<StartupDbPhase, string> = {
    'Preparing library database': 'Preparing library database',
    'Opening library': 'Opening library',
    'Backing up library': 'Backing up library',
    'Updating database schema': 'Preparing database',
    'Optimizing database': 'Optimizing database',
    'Loading library': 'Loading library',
};

const STARTUP_PHASE_COPY: Record<StartupDbPhase, string> = {
    'Preparing library database': 'Checking the local library database before Ambit opens.',
    'Opening library': 'Opening your library.',
    'Backing up library': 'Saving a copy of your library before this version updates it. A large library can take a few minutes.',
    'Updating database schema': 'Preparing the local database. Startup may take longer than usual this time.',
    'Optimizing database': 'Optimizing the local database for large libraries.',
    'Loading library': 'Loading your library.',
};

const SECONDARY_BUTTON =
    'rounded-xl bg-gray-100 px-4 py-2.5 text-sm font-bold text-gray-700 hover:bg-gray-200 dark:bg-white/10 dark:text-gray-200 dark:hover:bg-white/15';

interface StartupProblemProps {
    title: string;
    description: string;
    children: React.ReactNode;
}

const StartupProblem: React.FC<StartupProblemProps> = ({ title, description, children }) => (
    <main className="fixed inset-0 z-[10000] flex min-h-screen items-center justify-center bg-gray-50 p-4 text-gray-900 dark:bg-zinc-950 dark:text-white sm:p-8">
        <section className="w-full max-w-lg rounded-3xl border border-red-200 bg-white/85 p-6 shadow-2xl shadow-black/10 backdrop-blur-xl dark:border-red-500/20 dark:bg-zinc-900/85 sm:p-8">
            <div className="flex items-center gap-4">
                <div className="flex h-14 w-14 shrink-0 items-center justify-center rounded-2xl bg-red-500/10 text-red-600 dark:text-red-300">
                    <AlertCircle className="h-6 w-6" />
                </div>
                <div className="min-w-0">
                    <p className="text-xs font-black uppercase tracking-[0.22em] text-gray-500">Local database</p>
                    <h1 className="mt-1 text-xl font-black tracking-tight">{title}</h1>
                </div>
            </div>

            <p className="mt-6 text-sm leading-6 text-gray-600 dark:text-gray-300">{description}</p>

            {children}
        </section>
    </main>
);

export const StartupMaintenanceGate: React.FC<StartupMaintenanceGateProps> = ({ children }) => {
    const [phase, setPhase] = React.useState<StartupDbPhase>('Preparing library database');
    const [isReady, setIsReady] = React.useState(isBrowserMockMode());
    const [error, setError] = React.useState<string | null>(null);
    const [backupError, setBackupError] = React.useState<string | null>(null);
    // A new object starts another attempt.
    const [attempt, setAttempt] = React.useState({ withoutUpgradeBackup: false });
    const hasProblem = error !== null || backupError !== null;
    const isMaintenanceVisible = useDelayedBusyPresentation(!isReady && !hasProblem, {
        revealDelayMs: MAINTENANCE_REVEAL_DELAY_MS,
        minimumVisibleMs: MAINTENANCE_MIN_VISIBLE_MS,
        resetKey: 'local-database',
    });

    React.useEffect(() => {
        if (isReady) return;

        let isMounted = true;
        const prepareDatabase = async () => {
            try {
                setPhase('Preparing library database');
                await measureStartupPhase('database', () =>
                    getDb({
                        ...attempt,
                        onPhase: (nextPhase) => {
                            if (isMounted) setPhase(nextPhase);
                        },
                    })
                );
                if (isMounted) {
                    setIsReady(true);
                }
            } catch (err) {
                console.error('[Startup] Failed to prepare database', err);
                if (isMounted) {
                    const message = err instanceof Error ? err.message : String(err);
                    if (err instanceof UpgradeBackupError) setBackupError(message);
                    else setError(message);
                }
            }
        };

        void prepareDatabase();

        return () => {
            isMounted = false;
        };
    }, [isReady, attempt]);

    const startAgain = (withoutUpgradeBackup: boolean) => {
        setBackupError(null);
        setAttempt({ withoutUpgradeBackup });
    };

    if (!isReady && !hasProblem && !isMaintenanceVisible) {
        return null;
    }

    return (
        <>
            {isReady ? children : null}

            {!hasProblem && isMaintenanceVisible ? (
                <main
                    className="fixed inset-0 z-[10000] flex min-h-screen items-center justify-center bg-gray-50 p-4 text-gray-900 dark:bg-zinc-950 dark:text-white sm:p-8"
                    data-testid="startup-maintenance-gate"
                >
                    <StartupPreparationCard
                        phaseLabel="Local database"
                        icon={<Database className="h-7 w-7" />}
                        description={STARTUP_PHASE_COPY[phase]}
                        statusMessage={STARTUP_PHASE_LABELS[phase]}
                        reassurance="Please keep Ambit open."
                    />
                </main>
            ) : null}

            {backupError !== null ? (
                <StartupProblem
                    title="Your library could not be backed up"
                    description="This version needs to update your library, and earlier versions of Ambit cannot open it afterwards. Ambit saves a copy first, so that you can go back. Your library has not been changed."
                >
                    <p
                        role="alert"
                        className="mt-4 rounded-2xl border border-gray-200 bg-gray-50/80 px-4 py-3 text-sm font-semibold text-gray-800 dark:border-white/10 dark:bg-black/20 dark:text-gray-100"
                    >
                        {backupError}
                    </p>
                    <div className="mt-5 flex flex-wrap justify-end gap-2">
                        <button type="button" onClick={() => startAgain(true)} className={`${SECONDARY_BUTTON} mr-auto`}>
                            Update without a backup
                        </button>
                        <button
                            type="button"
                            onClick={() => void exit(0).catch((err) => console.error('[Startup] Failed to close Ambit', err))}
                            className={SECONDARY_BUTTON}
                        >
                            Close Ambit
                        </button>
                        <button
                            type="button"
                            onClick={() => startAgain(false)}
                            className="rounded-xl bg-sage-600 px-4 py-2.5 text-sm font-bold text-white hover:bg-sage-500"
                        >
                            Try again
                        </button>
                    </div>
                </StartupProblem>
            ) : null}

            {error !== null ? (
                <StartupProblem
                    title="Database startup failed"
                    description="Ambit could not prepare the local library database. Restart the app and contact support if this repeats."
                >
                    <pre className="mt-4 max-h-32 overflow-auto rounded-xl bg-black/30 p-3 text-xs text-red-200">{error}</pre>
                </StartupProblem>
            ) : null}
        </>
    );
};
