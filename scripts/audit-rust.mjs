import { spawnSync } from 'node:child_process';
import process from 'node:process';

const ignoredAdvisories = new Map([
    [
        'RUSTSEC-2026-0235',
        {
            packageName: 'rkyv',
            reason: "optional rkyv feature of rust_decimal is not enabled in Ambit's compiled dependency graph",
        },
    ],
    // Name the version when the lockfile holds several: `cargo tree --invert` needs it, and it fails
    // once that version is gone, so the entry has to be removed. Never list a version that has a fix.
    ...['RUSTSEC-2026-0724', 'RUSTSEC-2026-0740', 'RUSTSEC-2026-0752'].map((id) => [
        id,
        {
            packageName: 'zbus@3.15.2',
            reason: 'Linux-only D-Bus dependency of keyring 2, no fix in 3.x: https://github.com/AsuraAce/ambit/issues/353',
        },
    ]),
    [
        'RUSTSEC-2026-0741',
        {
            packageName: 'zvariant@3.15.2',
            reason: 'Linux-only D-Bus dependency of keyring 2, no fix in 3.x: https://github.com/AsuraAce/ambit/issues/353',
        },
    ],
]);

const describeFinding = (finding) => {
    const advisory = finding.advisory ?? {};
    const pkg = finding.package ?? {};
    return `${advisory.id ?? 'unknown'} ${pkg.name ?? advisory.package ?? 'unknown'}@${pkg.version ?? 'unknown'}: ${advisory.title ?? 'untitled advisory'}`;
};

const runAudit = () => {
    for (const [id, { packageName }] of ignoredAdvisories) {
        const treeResult = spawnSync(
            'cargo',
            ['tree', '--locked', '--manifest-path', 'src-tauri/Cargo.toml', '--target', 'x86_64-pc-windows-msvc', '--invert', packageName],
            {
                cwd: process.cwd(),
                encoding: 'utf8',
                maxBuffer: 64 * 1024 * 1024,
            }
        );

        if (treeResult.error || treeResult.status !== 0) {
            if (treeResult.stdout) {
                console.error(treeResult.stdout);
            }
            if (treeResult.stderr) {
                console.error(treeResult.stderr);
            }
            console.error(`Failed to verify that ignored advisory ${id} is outside the compiled dependency graph.`);
            process.exit(treeResult.status ?? 1);
        }

        if (treeResult.stdout.trim()) {
            console.error(`Ignored advisory ${id} is present in the compiled dependency graph:`);
            console.error(treeResult.stdout.trim());
            process.exit(1);
        }
    }

    const args = [
        'audit',
        '--file',
        'src-tauri/Cargo.lock',
        '--target-os',
        'windows',
        '--format',
        'json',
        ...[...ignoredAdvisories.keys()].flatMap((id) => ['--ignore', id]),
    ];

    const result = spawnSync('cargo', args, {
        cwd: process.cwd(),
        encoding: 'utf8',
        maxBuffer: 64 * 1024 * 1024,
    });

    if (result.error) {
        console.error(result.error.message);
        process.exit(1);
    }

    let report;
    try {
        report = JSON.parse(result.stdout);
    } catch (error) {
        if (result.stdout) {
            console.error(result.stdout);
        }
        if (result.stderr) {
            console.error(result.stderr);
        }
        console.error(`Failed to parse cargo audit JSON output: ${error.message}`);
        process.exit(result.status ?? 1);
    }

    const vulnerabilities = report.vulnerabilities?.list ?? [];
    if (vulnerabilities.length > 0) {
        console.error(`Rust advisory audit failed: ${vulnerabilities.length} unignored vulnerability finding(s).`);

        for (const finding of vulnerabilities) {
            console.error(`- ${describeFinding(finding)}`);
        }

        process.exit(1);
    }

    if (result.status !== 0) {
        if (result.stderr) {
            console.error(result.stderr);
        }
        console.error(`cargo audit exited with status ${result.status}.`);
        process.exit(result.status ?? 1);
    }

    const warnings = report.warnings ?? {};
    const warningEntries = Object.entries(warnings);
    const warningCount = warningEntries.reduce((total, [, items]) => total + items.length, 0);
    const warningSummary = warningEntries
        .filter(([, items]) => items.length > 0)
        .map(([kind, items]) => `${kind}: ${items.length}`)
        .join(', ');

    const dependencyCount = report.lockfile?.['dependency-count'] ?? 'unknown';
    console.log(`Rust advisory audit passed: 0 unignored vulnerabilities across ${dependencyCount} dependencies.`);
    console.log(`Ignored advisories: ${[...ignoredAdvisories.entries()].map(([id, { reason }]) => `${id} (${reason})`).join('; ')}`);

    if (warningCount > 0) {
        const packages = [
            ...new Set(
                warningEntries
                    .flatMap(([, items]) => items)
                    .map((item) => {
                        const pkg = item.package ?? {};
                        return `${pkg.name ?? item.advisory?.package ?? 'unknown'}@${pkg.version ?? 'unknown'}`;
                    })
            ),
        ];
        const shownPackages = packages.slice(0, 12).join(', ');
        const suffix = packages.length > 12 ? `, ... ${packages.length - 12} more` : '';

        console.warn(`Allowed cargo-audit warnings: ${warningCount}${warningSummary ? ` (${warningSummary})` : ''}.`);
        console.warn(`Warning packages: ${shownPackages}${suffix}.`);
    }
};

runAudit();
