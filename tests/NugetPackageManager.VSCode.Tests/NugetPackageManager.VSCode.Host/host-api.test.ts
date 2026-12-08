import * as assert from 'assert';
import * as sinon from 'sinon';
import * as vscode from 'vscode';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { repositoryPath } from '../test-paths';
import { createHostAPI } from '@/host/host-api';
import nugetApiFactory from '@/host/nuget/api-factory';
import coreProcess from '@/host/nuget/core-process';
import type { CoreCallOptions } from '@/host/nuget/core-client';
import NuGetConfigResolver from '@/host/utilities/nuget-config-resolver';
import CpmReader, { type CpmPackageMap } from '@/host/utilities/cpm-reader';
import TaskExecutorDefault, { DotnetError } from '@/host/utilities/task-executor';
import { OperationJobs } from '@/host/utilities/operation-jobs';
import { outdatedScans } from '@/host/utilities/outdated-scan-coordinator';
import { workspaceSnapshot } from '@/host/utilities/workspace-snapshot';
import { ScanProgress } from '@/host/utilities/scan-progress';
import type { Result } from '@/common/rpc/result';
import type { BatchUpdateResponse, GetJobResponse } from '@/common/rpc/types';
import { Logger } from '@/common/logger';

function fixturesRoot(): string {
    return repositoryPath('tests', 'NugetPackageManager.TestUtilities', 'Fixtures');
}

type CpmMapSpec = {
    unconditional?: Record<string, string>;
    conditional?: Array<{
        condition: string;
        framework: string;
        versions: Record<string, string>;
        order: number;
    }>;
};

function cpmMap(spec: CpmMapSpec = {}): CpmPackageMap {
    const conditional = (spec.conditional ?? []).map((entry) => ({
        ...entry,
        versions: new Map(Object.entries(entry.versions)),
    }));
    return {
        unconditional: new Map(Object.entries(spec.unconditional ?? {})),
        conditional,
        hasConditionalGroups: conditional.length > 0,
    };
}

/**
 * The maps the core would return for the fixtures these orchestration tests use. Parsing is pinned
 * by the core's CpmPropsReader tests, so here the map is plain test data.
 */
const FIXTURE_MAPS: Record<string, CpmPackageMap> = {
    'single-group.props': cpmMap({
        unconditional: { 'Newtonsoft.Json': '13.0.3', Serilog: '2.11.0' },
    }),
    'unconditional-plus-conditional.props': cpmMap({
        unconditional: { 'Pkg.Shared': '1.0.0', 'Pkg.UnconditionalOnly': '5.0.0' },
        conditional: [{
            condition: "$(TargetFramework.StartsWith('net10.0'))",
            framework: 'net10.0',
            versions: { 'Pkg.Shared': '2.0.0' },
            order: 3,
        }],
    }),
    'negated-positive.props': cpmMap({
        unconditional: {
            'Shared.Library': '1.0.0',
            'Aspire.Hosting.AppHost': '17.0.0-preview.1.26522.1',
        },
        conditional: [
            {
                condition: "!$(TargetFramework.StartsWith('net11.0'))",
                framework: 'not net11.0',
                versions: {
                    'Microsoft.Extensions.Logging': '10.0.13',
                    'Microsoft.Extensions.Hosting': '10.0.13',
                    'Microsoft.EntityFrameworkCore.Relational': '10.0.13',
                    'Npgsql.EntityFrameworkCore.PostgreSQL': '10.0.3',
                },
                order: 3,
            },
            {
                condition: "$(TargetFramework.StartsWith('net11.0'))",
                framework: 'net11.0',
                versions: {
                    'Microsoft.Extensions.Logging': '11.0.0-rc.2.26504.105',
                    'Microsoft.Extensions.Hosting': '11.0.0-rc.2.26504.105',
                    'Microsoft.EntityFrameworkCore.Relational': '11.0.0-rc.2.26504.105',
                    'Npgsql.EntityFrameworkCore.PostgreSQL': '11.0.0-rc.2',
                },
                order: 7,
            },
        ],
    }),
    'shared-id-positive-groups.props': cpmMap({
        conditional: [
            {
                condition: "$(TargetFramework.StartsWith('net8.0'))",
                framework: 'net8.0',
                versions: { 'Microsoft.Extensions.Http': '8.0.0', 'Microsoft.Extensions.Logging': '8.0.1' },
                order: 1,
            },
            {
                condition: "$(TargetFramework.StartsWith('net9.0'))",
                framework: 'net9.0',
                versions: { 'Microsoft.Extensions.Http': '9.0.0', 'Microsoft.Extensions.Logging': '9.0.1' },
                order: 3,
            },
        ],
    }),
};

/** Answers the host's CPM reads for the fixture instead of asking the (stubbed) core to parse. */
function stubCpmReader(
    sandbox: sinon.SinonSandbox,
    map: CpmPackageMap,
    propsPath: string
): void {
    sandbox.stub(CpmReader, 'FindCpmFilePathAsync').resolves(propsPath);
    sandbox.stub(CpmReader, 'ParseCpmFileAsync').resolves(map);
    sandbox.stub(CpmReader, 'GetFrameworkPackageMapAsync').resolves(map);
}

/**
 * Routes the core's calls for the host tests.
 *
 * `getProjects` is answered by whichever resolver the test installs with `stubProjectParsing`.
 * The CPM methods record the request the host made so the orchestration tests can assert on the
 * call; what the core does with it is pinned by the core's MSTest suite (including the golden
 * files in `tests/NugetPackageManager.TestUtilities/Fixtures/cpm/expected`).
 */
let projectResolver: ((projectPath: string) => Project | null) | null = null;

type CoreCall = { method: string; params: Record<string, unknown> };

let coreCalls: CoreCall[] = [];
let coreOverrides = new Map<
    string,
    (params: Record<string, unknown>, options?: CoreCallOptions) => unknown | Promise<unknown>
>();

function installCoreStub(sandbox: sinon.SinonSandbox): sinon.SinonStub {
    projectResolver = null;
    coreCalls = [];
    coreOverrides = new Map();

    return sandbox.stub(coreProcess, 'CallAsync').callsFake((async (
        method: string,
        params: Record<string, unknown>,
        _signal?: AbortSignal,
        options?: CoreCallOptions
    ) => {
        coreCalls.push({ method, params });
        const override = coreOverrides.get(method);
        if (override) {
            return override(params, options);
        }

        switch (method) {
            case 'getProjects': {
                const projects: Project[] = [];
                const projectPaths = (params as unknown as { projectPaths?: string[] }).projectPaths ?? [];
                for (const projectPath of projectPaths) {
                    const project = projectResolver?.(projectPath) ?? null;
                    if (project) projects.push(project);
                }

                // The real core streams one progress line per parsed project; the host's
                // forwarding is what these tests exercise, so the stub does the same.
                const total = projectPaths.length;
                for (let index = 0; index < total; index += 1) {
                    options?.onProgress?.({
                        stage: `Parsing projects (${index + 1}/${total})…`,
                        percent: Math.round(((index + 1) / Math.max(1, total)) * 100),
                        completed: index + 1,
                        total,
                    });
                }

                return projects;
            }

            case 'updateCpmVersions':
                return { applied: (params as unknown as { changes: unknown[] }).changes.length };

            case 'resolveCpmWriteTargets':
                // By default the write plan touches only the props file, which the snapshot set
                // already includes. Tests that need a property file override this via stubCoreCall.
                return { files: [] };

            case 'removePackageVersion':
                return { removed: true };

            case 'updatePackageVersion':
                return { updated: true };

            case 'getRestoredDirectDependencies':
                return { DirectByTfm: {}, HasDirectSection: false };

            case 'computeRequirementClosure':
                return { Conflicts: [], Planned: {} };

            case 'orderRequirements':
                return { orders: {} };

            case 'analyzeProjectDependencies':
                return { Issues: [], Skipped: true, Reason: 'project has not been restored' };

            case 'classifyDotnetFailure': {
                const output = (params as unknown as { output?: string }).output ?? '';
                return { Kind: 'Unknown', Summary: output, Hint: '', Detail: output };
            }

            default:
                throw new Error(`unexpected core method: ${method}`);
        }
    }) as never);
}

/** Replaces one core method for the current test, e.g. to simulate the write a restore then fails on. */
function stubCoreCall(
    method: string,
    handler: (params: Record<string, unknown>, options?: CoreCallOptions) => unknown | Promise<unknown>
): void {
    coreOverrides.set(method, handler);
}

/** The params of every recorded call to one core method, in order. */
function coreCallsTo(method: string): Array<Record<string, unknown>> {
    return coreCalls.filter((call) => call.method === method).map((call) => call.params);
}

let coreStub: sinon.SinonStub | undefined;

/** Installs the projects the core should report; the router is created in `setup`. */
function stubProjectParsing(
    resolve: (projectPath: string) => Project | null
): sinon.SinonStub {
    projectResolver = resolve;
    return coreStub as sinon.SinonStub;
}

/** Polls a host job until it leaves `running`, the way every view does. */
async function waitForJobAsync(
    api: ReturnType<typeof createHostAPI>,
    jobId: string
): Promise<Result<GetJobResponse>> {
    let status = await api.getJobAsync({ JobId: jobId });
    for (let i = 0; i < 400; i += 1) {
        if (!status.ok || status.value.State !== 'running') return status;
        await new Promise((resolve) => setTimeout(resolve, 5));
        status = await api.getJobAsync({ JobId: jobId });
    }
    return status;
}

suite('HostAPI Tests', () => {
    let sandbox: sinon.SinonSandbox;
    /** Flipped by the tests that exercise the .NET core path. */
    let coreConfigured = false;

    setup(() => {
        sandbox = sinon.createSandbox();
        sandbox.stub(Logger, 'info');
        sandbox.stub(Logger, 'debug');
        sandbox.stub(Logger, 'warn');
        sandbox.stub(Logger, 'error');

        // The snapshot, the scan coordinator and the progress registry are module-level state
        // shared by every `createHostAPI()` caller, so each test starts from a clean workspace.
        workspaceSnapshot.Reset();
        outdatedScans.Reset();
        ScanProgress.Reset();
        // The snapshot arms a file watcher; these tests must not leave real ones behind.
        sandbox.stub(vscode.workspace, 'createFileSystemWatcher').returns({
            onDidChange: () => ({ dispose: () => undefined }),
            onDidCreate: () => ({ dispose: () => undefined }),
            onDidDelete: () => ({ dispose: () => undefined }),
            dispose: () => undefined,
        } as unknown as vscode.FileSystemWatcher);

        // The in-process path is what these tests exercise; the .NET core has its own suite.
        coreConfigured = false;
        sandbox.stub(coreProcess, 'IsConfigured').get(() => coreConfigured);
        coreStub = installCoreStub(sandbox);
    });

    teardown(() => {
        workspaceSnapshot.Reset();
        outdatedScans.Reset();
        ScanProgress.Reset();
        sandbox.restore();
    });

    // ----------------------------------------------------------------
    // getProjects
    // ----------------------------------------------------------------
    suite('getProjects', () => {
        test('delegates to the .NET core when it is configured', async () => {
            coreConfigured = true;
            const projectUri = { fsPath: '/ws/MyApp/MyApp.csproj' } as vscode.Uri;
            sandbox.stub(vscode.workspace, 'findFiles').resolves([projectUri]);
            stubProjectParsing(() => ({
                Name: 'FromCore',
                Path: '/ws/MyApp/MyApp.csproj',
                Packages: [],
                CpmEnabled: false,
            } as Project));

            const api = createHostAPI();
            const result = await api.getProjectsAsync({});

            assert.ok(result.ok);
            assert.strictEqual(result.value.Projects[0]!.Name, 'FromCore');
            assert.strictEqual(coreStub!.firstCall.args[0], 'getProjects');
        });

        test('reports a failure when the core cannot parse the workspace', async () => {
            coreConfigured = true;
            const projectUri = { fsPath: '/ws/MyApp/MyApp.csproj' } as vscode.Uri;
            sandbox.stub(vscode.workspace, 'findFiles').resolves([projectUri]);
            projectResolver = () => {
                throw new Error('core exploded');
            };

            const api = createHostAPI();
            const result = await api.getProjectsAsync({});

            assert.strictEqual(result.ok, false);
        });

        test('returns sorted projects on success', async () => {
            const projectUri = { fsPath: '/ws/MyApp/MyApp.csproj' } as vscode.Uri;
            sandbox.stub(vscode.workspace, 'findFiles').resolves([projectUri]);
            stubProjectParsing(() => ({
                Name: 'MyApp',
                Path: '/ws/MyApp/MyApp.csproj',
                Packages: [],
                CpmEnabled: false,
            } as Project));

            const api = createHostAPI();
            const result = await api.getProjectsAsync({ ForceReload: false });

            assert.ok(result.ok);
            assert.strictEqual(result.value.Projects.length, 1);
            assert.strictEqual(result.value.Projects[0]!.Name, 'MyApp');
        });

        test('returns empty Projects when no project files found', async () => {
            sandbox.stub(vscode.workspace, 'findFiles').resolves([]);

            const api = createHostAPI();
            const result = await api.getProjectsAsync({});

            assert.ok(result.ok);
            assert.deepStrictEqual(result.value.Projects, []);
        });

        test('skips projects that fail to parse', async () => {
            const uri1 = { fsPath: '/ws/A.csproj' } as vscode.Uri;
            const uri2 = { fsPath: '/ws/B.csproj' } as vscode.Uri;
            sandbox.stub(vscode.workspace, 'findFiles').resolves([uri1, uri2]);

            stubProjectParsing((projectPath) =>
                projectPath === '/ws/A.csproj'
                    ? ({ Name: 'A', Path: '/ws/A.csproj', Packages: [], CpmEnabled: false } as Project)
                    : null
            );

            const api = createHostAPI();
            const result = await api.getProjectsAsync({});

            assert.ok(result.ok);
            assert.strictEqual(result.value.Projects.length, 1);
            assert.strictEqual(result.value.Projects[0]!.Name, 'A');
        });

        test('parses the whole workspace in exactly one getProjects core call', async () => {
            const uris = [
                { fsPath: '/ws/A.csproj' } as vscode.Uri,
                { fsPath: '/ws/B.csproj' } as vscode.Uri,
                { fsPath: '/ws/C.csproj' } as vscode.Uri,
            ];
            sandbox.stub(vscode.workspace, 'findFiles').resolves(uris);
            stubProjectParsing((projectPath) =>
                ({ Name: projectPath, Path: projectPath, Packages: [], CpmEnabled: false } as Project)
            );

            const api = createHostAPI();
            const result = await api.getProjectsAsync({});

            assert.ok(result.ok);
            assert.strictEqual(result.value.Projects.length, 3);

            const parseCalls = coreCallsTo('getProjects');
            assert.strictEqual(parseCalls.length, 1, 'the whole workspace must be one core call');
            assert.deepStrictEqual(parseCalls[0]!.projectPaths, [
                '/ws/A.csproj',
                '/ws/B.csproj',
                '/ws/C.csproj',
            ]);
            assert.strictEqual(parseCalls[0]!.reportProgress, true);
        });

        test('reports a cancelled caller as a cancel instead of a parse failure', async () => {
            // The project tree starts the job and the request may be cancelled mid-flight; that is
            // not the core failing to parse the workspace.
            const controller = new AbortController();
            controller.abort();
            const errorLog = Logger.error as unknown as sinon.SinonStub;

            const result = await createHostAPI().getProjectsAsync({}, controller.signal);

            assert.ok(!result.ok);
            assert.strictEqual(result.error, 'The request was cancelled.');
            assert.strictEqual(errorLog.callCount, 0);
        });
    });

    // ----------------------------------------------------------------
    // workspaceScan job
    // ----------------------------------------------------------------
    suite('workspaceScan job', () => {
        function projectAt(projectPath: string): Project {
            return {
                Name: path.basename(projectPath, path.extname(projectPath)),
                Path: projectPath,
                Packages: [],
                CpmEnabled: false,
            } as Project;
        }

        function scanStatus(status: Result<GetJobResponse>) {
            assert.ok(status.ok, status.ok ? '' : status.error);
            if (status.value.Kind !== 'workspaceScan') {
                throw new Error(`Unexpected job kind: ${status.value.Kind}`);
            }
            return status.value;
        }

        test('completes a job with the parsed project list', async () => {
            const projectUris = [
                { fsPath: '/ws/A/A.csproj' } as vscode.Uri,
                { fsPath: '/ws/B/B.csproj' } as vscode.Uri,
            ];
            sandbox.stub(vscode.workspace, 'findFiles').resolves(projectUris);
            stubProjectParsing((projectPath) => projectAt(projectPath));

            const api = createHostAPI();
            const started = await api.startWorkspaceScanAsync({});
            assert.ok(started.ok, started.ok ? '' : started.error);

            const status = scanStatus(await waitForJobAsync(api, started.value.JobId));

            assert.strictEqual(status.State, 'completed');
            assert.strictEqual(status.Percent, 100);
            assert.deepStrictEqual(
                status.Response?.Projects.map((project) => project.Name).sort(),
                ['A', 'B']
            );
            assert.strictEqual(
                coreCallsTo('getProjects').length,
                1,
                'the scan parses the workspace in one core call'
            );
        });

        test('applies the solution restriction to the scanned projects', async () => {
            const workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'host-workspace-scan-'));
            const solutionPath = path.join(workspaceDir, 'App.sln');
            fs.writeFileSync(
                solutionPath,
                [
                    'Microsoft Visual Studio Solution File, Format Version 12.00',
                    'Project("{9A19103F-16F7-4668-BE54-9A1E7A4F7556}") = "A", "src\\A\\A.csproj", "{11111111-1111-1111-1111-111111111111}"',
                    'EndProject',
                ].join('\n'),
                'utf8'
            );

            try {
                const inSolution = { fsPath: path.join(workspaceDir, 'src', 'A', 'A.csproj') } as vscode.Uri;
                const outside = { fsPath: path.join(workspaceDir, 'tools', 'B.csproj') } as vscode.Uri;
                sandbox.stub(vscode.workspace, 'findFiles').callsFake(
                    (async (include: vscode.GlobPattern) => (
                        include === '*.{sln,slnx}'
                            ? [{ fsPath: solutionPath } as vscode.Uri]
                            : [inSolution, outside]
                    )) as typeof vscode.workspace.findFiles
                );
                stubProjectParsing((projectPath) => projectAt(projectPath));

                const api = createHostAPI();
                const started = await api.startWorkspaceScanAsync({});
                assert.ok(started.ok, started.ok ? '' : started.error);

                const status = scanStatus(await waitForJobAsync(api, started.value.JobId));

                assert.strictEqual(status.State, 'completed');
                assert.deepStrictEqual(
                    status.Response?.Projects.map((project) => project.Path),
                    [path.join(workspaceDir, 'src', 'A', 'A.csproj')],
                    'only the projects the solution references are scanned'
                );
            } finally {
                fs.rmSync(workspaceDir, { recursive: true, force: true });
            }
        });

        test('reports the core parse progress on the job', async () => {
            const projectUris = [
                { fsPath: '/ws/A/A.csproj' } as vscode.Uri,
                { fsPath: '/ws/B/B.csproj' } as vscode.Uri,
                { fsPath: '/ws/C/C.csproj' } as vscode.Uri,
            ];
            sandbox.stub(vscode.workspace, 'findFiles').resolves(projectUris);

            let releaseParse!: () => void;
            const parseGate = new Promise<void>((resolve) => { releaseParse = resolve; });

            stubCoreCall('getProjects', async (params, options) => {
                const projectPaths = (params as { projectPaths?: string[] }).projectPaths ?? [];
                options?.onProgress?.({
                    stage: 'Parsing projects (2/3)…',
                    percent: 67,
                    completed: 2,
                    total: 3,
                });
                await parseGate;
                return projectPaths.map((projectPath) => projectAt(projectPath));
            });

            const api = createHostAPI();
            const started = await api.startWorkspaceScanAsync({});
            assert.ok(started.ok, started.ok ? '' : started.error);

            let status = await api.getJobAsync({ JobId: started.value.JobId });
            for (let i = 0; i < 400; i += 1) {
                if (status.ok && status.value.Stage.startsWith('Parsing projects')) break;
                await new Promise((resolve) => setTimeout(resolve, 5));
                status = await api.getJobAsync({ JobId: started.value.JobId });
            }

            assert.ok(status.ok);
            assert.strictEqual(status.value.Stage, 'Parsing projects (2/3)…');
            assert.strictEqual(status.value.Percent, 67);

            releaseParse();
            const finished = scanStatus(await waitForJobAsync(api, started.value.JobId));
            assert.strictEqual(finished.State, 'completed');
            assert.strictEqual(finished.Response?.Projects.length, 3);
        });

        test('fails the job when the core parses none of the discovered projects', async () => {
            sandbox.stub(vscode.workspace, 'findFiles').resolves([
                { fsPath: '/ws/A/A.csproj' } as vscode.Uri,
            ]);
            stubProjectParsing(() => null);

            const api = createHostAPI();
            const started = await api.startWorkspaceScanAsync({});
            assert.ok(started.ok, started.ok ? '' : started.error);

            const status = scanStatus(await waitForJobAsync(api, started.value.JobId));

            assert.strictEqual(status.State, 'failed');
            assert.match(status.Error ?? '', /could not parse any of the 1 project/);
        });
    });

    // ----------------------------------------------------------------
    // getConfiguration
    // ----------------------------------------------------------------
    suite('getConfiguration', () => {
        test('returns configuration with sources', async () => {
            const configStub = {
                get: sandbox.stub(),
            };
            configStub.get.withArgs('skipRestore').returns(false);
            configStub.get.withArgs('enablePackageVersionInlineInfo').returns(false);
            configStub.get.withArgs('prerelease').returns(false);
            configStub.get.withArgs('statusBarLoadingIndicator').returns(false);
            configStub.get.withArgs('sources').returns([]);

            sandbox.stub(vscode.workspace, 'getConfiguration').returns(configStub as unknown as vscode.WorkspaceConfiguration);
            sandbox.stub(vscode.workspace, 'workspaceFolders').value([{ uri: { fsPath: '/ws' } }]);
            sandbox.stub(NuGetConfigResolver, 'GetSourcesAndDecodePasswordsAsync').resolves([
                { Name: 'nuget.org', Url: 'https://api.nuget.org/v3/index.json' },
            ]);

            const api = createHostAPI();
            const result = await api.getConfigurationAsync();

            assert.ok(result.ok);
            assert.strictEqual(result.value.Configuration.Sources.length, 1);
            assert.strictEqual(result.value.Configuration.Sources[0]!.Name, 'nuget.org');
            assert.strictEqual(result.value.Configuration.SkipRestore, false);
        });

        test('returns configuration with empty sources when none configured', async () => {
            const configStub = { get: sandbox.stub() };
            configStub.get.returns(false);
            configStub.get.withArgs('sources').returns([]);

            sandbox.stub(vscode.workspace, 'getConfiguration').returns(configStub as unknown as vscode.WorkspaceConfiguration);
            sandbox.stub(vscode.workspace, 'workspaceFolders').value(undefined);
            sandbox.stub(NuGetConfigResolver, 'GetSourcesAndDecodePasswordsAsync').resolves([]);

            const api = createHostAPI();
            const result = await api.getConfigurationAsync();

            assert.ok(result.ok);
            assert.deepStrictEqual(result.value.Configuration.Sources, []);
        });
    });

    // ----------------------------------------------------------------
    // getOperationProgress
    // ----------------------------------------------------------------
    suite('getOperationProgress', () => {
        test('returns Active=false when no operation is running', async () => {
            sandbox.stub(TaskExecutorDefault, 'GetProgress').returns(null);

            const api = createHostAPI();
            const result = await api.getOperationProgressAsync({ OperationId: 'op-123' });

            assert.ok(result.ok);
            assert.strictEqual(result.value.Active, false);
            assert.strictEqual(result.value.Percent, 0);
            assert.strictEqual(result.value.Stage, '');
        });

        test('returns Active=true with stage and percent when operation running', async () => {
            sandbox.stub(TaskExecutorDefault, 'GetProgress').returns({ stage: 'Resolving...', percent: 20 });

            const api = createHostAPI();
            const result = await api.getOperationProgressAsync({ OperationId: 'op-456' });

            assert.ok(result.ok);
            assert.strictEqual(result.value.Active, true);
            assert.strictEqual(result.value.Stage, 'Resolving...');
            assert.strictEqual(result.value.Percent, 20);
        });
    });

    // ----------------------------------------------------------------
    // showConfirmation
    // ----------------------------------------------------------------
    suite('showConfirmation', () => {
        test('returns Confirmed=true when user clicks Yes', async () => {
            sandbox.stub(vscode.window, 'showWarningMessage').resolves('Yes' as unknown as vscode.MessageItem);

            const api = createHostAPI();
            const result = await api.showConfirmationAsync({ Message: 'Are you sure?' });

            assert.ok(result.ok);
            assert.strictEqual(result.value.Confirmed, true);
        });

        test('returns Confirmed=false when user dismisses dialog', async () => {
            sandbox.stub(vscode.window, 'showWarningMessage').resolves(undefined);

            const api = createHostAPI();
            const result = await api.showConfirmationAsync({ Message: 'Are you sure?' });

            assert.ok(result.ok);
            assert.strictEqual(result.value.Confirmed, false);
        });
    });

    // ----------------------------------------------------------------
    // getPackages — error path
    // ----------------------------------------------------------------
    suite('getPackages', () => {
        test('returns fail result when API throws', async () => {
            sandbox.stub(vscode.workspace, 'workspaceFolders').value([{ uri: { fsPath: '/ws' } }]);
            sandbox.stub(NuGetConfigResolver, 'GetSourcesAndDecodePasswordsAsync').resolves([
                { Name: 'nuget.org', Url: 'https://api.nuget.org/v3/index.json' },
            ]);
            const mockApi = {
                GetPackagesAsync: sandbox.stub().rejects(new Error('Network error')),
                ClearPackageCache: sandbox.stub(),
            };
            sandbox.stub(nugetApiFactory, 'GetSourceApiAsync').resolves(mockApi as unknown as Awaited<ReturnType<typeof nugetApiFactory.GetSourceApiAsync>>);

            const api = createHostAPI();
            const result = await api.getPackagesAsync({
                Url: 'https://api.nuget.org/v3/index.json',
                Filter: 'Newtonsoft',
                Prerelease: false,
                Skip: 0,
                Take: 20,
            });

            assert.ok(!result.ok);
            assert.ok(result.error.includes('Network error'));
        });

        test('returns packages on success', async () => {
            sandbox.stub(vscode.workspace, 'workspaceFolders').value([{ uri: { fsPath: '/ws' } }]);
            sandbox.stub(NuGetConfigResolver, 'GetSourcesAndDecodePasswordsAsync').resolves([]);
            const mockApi = {
                GetPackagesAsync: sandbox.stub().resolves({ data: [{ Id: 'Newtonsoft.Json', Name: 'Newtonsoft.Json', Version: '13.0.1' }] }),
            };
            sandbox.stub(nugetApiFactory, 'GetSourceApiAsync').resolves(mockApi as unknown as Awaited<ReturnType<typeof nugetApiFactory.GetSourceApiAsync>>);

            const api = createHostAPI();
            const result = await api.getPackagesAsync({
                Url: 'https://api.nuget.org/v3/index.json',
                Filter: 'Newtonsoft',
                Prerelease: false,
                Skip: 0,
                Take: 20,
            });

            assert.ok(result.ok);
            assert.strictEqual(result.value.Packages.length, 1);
            assert.strictEqual(result.value.Packages[0]!.Id, 'Newtonsoft.Json');
            assert.strictEqual(result.value.Packages[0]!.SourceUrl, 'https://api.nuget.org/v3/index.json');
        });

        test('tags each search result with the source that returned it', async () => {
            const sources = [
                { Name: 'one', Url: 'https://one.example/v3/index.json' },
                { Name: 'two', Url: 'https://two.example/v3/index.json' },
            ];
            sandbox.stub(vscode.workspace, 'workspaceFolders').value([{ uri: { fsPath: '/ws' } }]);
            sandbox.stub(NuGetConfigResolver, 'GetSourcesAndDecodePasswordsAsync').resolves(sources);
            sandbox.stub(nugetApiFactory, 'GetSourceApiAsync').callsFake(async (url: string) => ({
                GetPackagesAsync: async () => ({
                    data: [{
                        Id: url.includes('one') ? 'One.Pkg' : 'Two.Pkg',
                        Name: url.includes('one') ? 'One.Pkg' : 'Two.Pkg',
                        Version: '1.0.0',
                    }],
                }),
            }) as unknown as Awaited<ReturnType<typeof nugetApiFactory.GetSourceApiAsync>>);

            const api = createHostAPI();
            const result = await api.getPackagesAsync({
                Url: '',
                Filter: 'pkg',
                Prerelease: false,
                Skip: 0,
                Take: 20,
            });

            assert.ok(result.ok);
            const byId = new Map(result.value.Packages.map((pkg) => [pkg.Id, pkg.SourceUrl]));
            assert.strictEqual(byId.get('One.Pkg'), sources[0]!.Url);
            assert.strictEqual(byId.get('Two.Pkg'), sources[1]!.Url);
        });
    });

    // ----------------------------------------------------------------
    // getPackage — cross-source popularity fallback
    // ----------------------------------------------------------------
    suite('getPackage across sources', () => {
        const OFFLINE_URL = 'https://offline.example/v3/index.json';
        const NUGET_URL = 'https://api.nuget.org/v3/index.json';

        /**
         * The copy served by the offline feed in the report: the package, but no
         * SearchQueryService, so no popularity data and only the one version it has.
         */
        function offlinePackage(): Package {
            return {
                Id: 'Coverlet.Collector',
                Name: 'Coverlet.Collector',
                Authors: ['Coverlet'],
                Description: 'Served by the offline feed',
                IconUrl: '',
                LicenseUrl: '',
                ProjectUrl: '',
                Registration: '',
                TotalDownloads: null,
                Verified: null,
                InstalledVersion: '6.0.0',
                Version: '6.0.0',
                Versions: [{ Version: '6.0.0', Downloads: null }, { Version: '6.0.1' }],
                Tags: [],
            };
        }

        /** The nuget.org copy: popularity data, and a version the offline feed lacks. */
        function nugetPackage(): Package {
            return {
                Id: 'Coverlet.Collector',
                Name: 'Coverlet.Collector',
                Authors: ['Coverlet'],
                Description: 'Served by nuget.org',
                IconUrl: '',
                LicenseUrl: '',
                ProjectUrl: '',
                Registration: '',
                TotalDownloads: 1122400000,
                Verified: true,
                InstalledVersion: '',
                Version: '7.0.0',
                Versions: [
                    { Version: '6.0.0', Downloads: 100 },
                    { Version: '6.0.1', Downloads: 200 },
                    { Version: '7.0.0', Downloads: 300 },
                ],
                Tags: [],
            };
        }

        function stubSources(
            packages: Record<string, () => Package | undefined>
        ): { offline: sinon.SinonStub; nuget: sinon.SinonStub } {
            sandbox.stub(vscode.workspace, 'workspaceFolders').value([{ uri: { fsPath: '/ws' } }]);
            sandbox.stub(NuGetConfigResolver, 'GetSourcesAndDecodePasswordsAsync').resolves([
                { Name: 'Microsoft Visual Studio Offline Packages', Url: OFFLINE_URL },
                { Name: 'nuget.org', Url: NUGET_URL },
            ]);

            const makeGetPackage = (url: string): sinon.SinonStub =>
                sandbox.stub().callsFake(async () => {
                    const data = packages[url]?.();
                    return data
                        ? { data, isError: false, errorMessage: undefined }
                        : { data: undefined, isError: true, errorMessage: "Package couldn't be found" };
                });
            const offline = makeGetPackage(OFFLINE_URL);
            const nuget = makeGetPackage(NUGET_URL);

            // The configured order decides which feed answers first.
            const factory = sandbox.stub(nugetApiFactory, 'GetSourceApiAsync');
            factory.onCall(0).resolves(
                { GetPackageAsync: offline } as unknown as Awaited<ReturnType<typeof nugetApiFactory.GetSourceApiAsync>>
            );
            factory.onCall(1).resolves(
                { GetPackageAsync: nuget } as unknown as Awaited<ReturnType<typeof nugetApiFactory.GetSourceApiAsync>>
            );

            return { offline, nuget };
        }

        test('merges popularity from a later feed but keeps the serving source and versions', async () => {
            stubSources({ [OFFLINE_URL]: offlinePackage, [NUGET_URL]: nugetPackage });

            const result = await createHostAPI().getPackageAsync({
                Url: '',
                Id: 'Coverlet.Collector',
                Prerelease: false,
            });

            assert.ok(result.ok, result.ok ? '' : result.error);
            assert.strictEqual(result.value.SourceUrl, OFFLINE_URL, 'the source badge stays the serving feed');

            const pkg = result.value.Package;
            assert.strictEqual(pkg.Description, 'Served by the offline feed');
            assert.deepStrictEqual(pkg.Versions.map((version) => version.Version), ['6.0.0', '6.0.1']);
            assert.strictEqual(pkg.TotalDownloads, 1122400000);
            assert.strictEqual(pkg.Verified, true);
            assert.strictEqual(pkg.Versions[0]!.Downloads, 100);
            assert.strictEqual(pkg.Versions[1]!.Downloads, 200);
        });

        test('stops at the first feed that publishes popularity data', async () => {
            const { nuget } = stubSources({ [OFFLINE_URL]: nugetPackage, [NUGET_URL]: offlinePackage });

            const result = await createHostAPI().getPackageAsync({
                Url: '',
                Id: 'Coverlet.Collector',
                Prerelease: false,
            });

            assert.ok(result.ok, result.ok ? '' : result.error);
            assert.strictEqual(result.value.SourceUrl, OFFLINE_URL);
            assert.strictEqual(result.value.Package.TotalDownloads, 1122400000);
            assert.strictEqual(nuget.called, false, 'no second feed is contacted once popularity is known');
        });

        test('keeps the package with null popularity when no feed has any', async () => {
            stubSources({ [OFFLINE_URL]: offlinePackage, [NUGET_URL]: offlinePackage });

            const result = await createHostAPI().getPackageAsync({
                Url: '',
                Id: 'Coverlet.Collector',
                Prerelease: false,
            });

            assert.ok(result.ok, result.ok ? '' : result.error);
            assert.strictEqual(result.value.Package.TotalDownloads, null);
            assert.strictEqual(result.value.Package.Verified, null);
        });

        test('fails when no configured feed knows the package', async () => {
            stubSources({});

            const result = await createHostAPI().getPackageAsync({
                Url: '',
                Id: 'Coverlet.Collector',
                Prerelease: false,
            });

            assert.ok(!result.ok);
            assert.match(result.error, /any source/);
        });

        test('fills popularity for a duplicate search hit instead of dropping it', async () => {
            sandbox.stub(vscode.workspace, 'workspaceFolders').value([{ uri: { fsPath: '/ws' } }]);
            sandbox.stub(NuGetConfigResolver, 'GetSourcesAndDecodePasswordsAsync').resolves([
                { Name: 'Microsoft Visual Studio Offline Packages', Url: OFFLINE_URL },
                { Name: 'nuget.org', Url: NUGET_URL },
            ]);

            const factory = sandbox.stub(nugetApiFactory, 'GetSourceApiAsync');
            factory.onCall(0).resolves(
                { GetPackagesAsync: async () => ({ data: [offlinePackage()] }) } as unknown as Awaited<
                    ReturnType<typeof nugetApiFactory.GetSourceApiAsync>
                >
            );
            factory.onCall(1).resolves(
                { GetPackagesAsync: async () => ({ data: [nugetPackage()] }) } as unknown as Awaited<
                    ReturnType<typeof nugetApiFactory.GetSourceApiAsync>
                >
            );

            const result = await createHostAPI().getPackagesAsync({
                Url: '',
                Filter: 'coverlet',
                Prerelease: false,
                Skip: 0,
                Take: 20,
            });

            assert.ok(result.ok, result.ok ? '' : result.error);
            assert.strictEqual(result.value.Packages.length, 1);

            const row = result.value.Packages[0]!;
            assert.strictEqual(row.Description, 'Served by the offline feed');
            assert.deepStrictEqual(row.Versions.map((version) => version.Version), ['6.0.0', '6.0.1']);
            assert.strictEqual(row.TotalDownloads, 1122400000);
            assert.strictEqual(row.Versions[0]!.Downloads, 100);
        });
    });

    // ----------------------------------------------------------------
    // getPackageFrameworks
    // ----------------------------------------------------------------
    suite('getPackageFrameworks', () => {
        test('passes the id, version and source through and returns the groups', async () => {
            const groups: PackageFrameworkGroup[] = [{
                Product: '.NET',
                Frameworks: [
                    { Name: 'net8.0', IsComputed: false },
                    { Name: 'net9.0', IsComputed: true },
                ],
            }];
            const getFrameworks = sandbox.stub().resolves({ data: { Groups: groups } });
            const factory = sandbox.stub(nugetApiFactory, 'GetSourceApiAsync').resolves(
                { GetPackageFrameworksAsync: getFrameworks } as unknown as Awaited<
                    ReturnType<typeof nugetApiFactory.GetSourceApiAsync>
                >
            );

            const result = await createHostAPI().getPackageFrameworksAsync({
                Url: 'https://api.nuget.org/v3/index.json',
                Id: 'Serilog',
                Version: '4.0.0',
            });

            assert.ok(result.ok, result.ok ? '' : result.error);
            assert.deepStrictEqual(result.value.Groups, groups);
            assert.ok(factory.calledOnceWith('https://api.nuget.org/v3/index.json'));
            assert.ok(getFrameworks.calledOnceWith('Serilog', '4.0.0'));
        });

        test('requires a source url', async () => {
            const result = await createHostAPI().getPackageFrameworksAsync({
                Url: '',
                Id: 'Serilog',
                Version: '4.0.0',
            });

            assert.ok(!result.ok);
            assert.match(result.error, /SourceUrl/);
        });

        test('reports a source failure instead of an empty list', async () => {
            sandbox.stub(nugetApiFactory, 'GetSourceApiAsync').resolves(
                {
                    GetPackageFrameworksAsync: sandbox.stub().rejects(new Error('package not found')),
                } as unknown as Awaited<ReturnType<typeof nugetApiFactory.GetSourceApiAsync>>
            );

            const result = await createHostAPI().getPackageFrameworksAsync({
                Url: 'file:///ws/local-feed',
                Id: 'Local.Test',
                Version: '1.0.0',
            });

            assert.ok(!result.ok);
            assert.match(result.error, /package not found/);
        });
    });

    // ----------------------------------------------------------------
    // getOutdatedPackages
    // ----------------------------------------------------------------
    suite('getOutdatedPackages', () => {
        function makeProjectUri(fsPath: string): vscode.Uri {
            return { fsPath } as vscode.Uri;
        }

        function makeProject(name: string, pkgPath: string, pkgVersion: string): Project {
            return {
                Name: name,
                Path: pkgPath,
                CpmEnabled: false,
                Packages: [{ Id: 'Newtonsoft.Json', Version: pkgVersion, IsPinned: false }],
            } as unknown as Project;
        }

        function setupNugetApi(latestVersion: string) {
            const mockApi = {
                GetPackagesAsync: sandbox.stub().resolves({
                    data: [{ Name: 'Newtonsoft.Json', Id: 'Newtonsoft.Json', Version: latestVersion }],
                }),
                GetVersionCompatibilityAsync: sandbox.stub().callsFake(
                    async (_id: string, _frameworks: string[], versions: string[]) => ({
                        data: versions.map((version) => ({ Version: version, Compatible: true, Known: false })),
                    })
                ),
            };
            sandbox.stub(nugetApiFactory, 'GetSourceApiAsync').resolves(
                mockApi as unknown as Awaited<ReturnType<typeof nugetApiFactory.GetSourceApiAsync>>
            );
            return mockApi;
        }

        setup(() => {
            sandbox.stub(vscode.workspace, 'workspaceFolders').value([{ uri: { fsPath: '/ws' } }]);
            sandbox.stub(NuGetConfigResolver, 'GetSourcesAndDecodePasswordsAsync').resolves([
                { Name: 'nuget.org', Url: 'https://api.nuget.org/v3/index.json' },
            ]);
        });

        test('reports package as outdated when one project is behind latest (min-version aggregation)', async () => {
            // Project A has 1.0.0, Project B has 2.0.0, latest is 2.0.0.
            // With min-version tracking the entry version should be 1.0.0, which IS older than 2.0.0.
            const uriA = makeProjectUri('/ws/A.csproj');
            const uriB = makeProjectUri('/ws/B.csproj');
            sandbox.stub(vscode.workspace, 'findFiles').resolves([uriA, uriB]);

            stubProjectParsing((projectPath) =>
                projectPath === '/ws/A.csproj'
                    ? makeProject('A', '/ws/A.csproj', '1.0.0')
                    : makeProject('B', '/ws/B.csproj', '2.0.0')
            );

            setupNugetApi('2.0.0');

            const api = createHostAPI();
            const result = await api.getOutdatedPackagesAsync({ ForceReload: false, Prerelease: false });

            assert.ok(result.ok);
            assert.strictEqual(result.value.Packages.length, 1);
            assert.strictEqual(result.value.Packages[0]!.Id, 'Newtonsoft.Json');
            assert.strictEqual(result.value.Packages[0]!.InstalledVersion, '1.0.0');
            assert.strictEqual(result.value.Packages[0]!.LatestVersion, '2.0.0');
            assert.strictEqual(result.value.Packages[0]!.Projects.length, 2);
        });

        test('reports live scan progress for a ScanId and clears it when the scan finishes', async () => {
            const uri = makeProjectUri('/ws/A.csproj');
            let releaseFind: (() => void) | undefined;
            const gate = new Promise<void>((resolve) => { releaseFind = resolve; });
            sandbox.stub(vscode.workspace, 'findFiles').callsFake(async () => {
                await gate;
                return [uri];
            });
            stubProjectParsing(() => makeProject('A', '/ws/A.csproj', '1.0.0'));
            setupNugetApi('2.0.0');

            const api = createHostAPI();
            const scanId = 'scan-progress-test';
            const scan = api.getOutdatedPackagesAsync({ ForceReload: false, Prerelease: false, ScanId: scanId });

            let inFlight = await api.getOutdatedScanProgressAsync({ ScanId: scanId });
            for (let i = 0; i < 200; i += 1) {
                if (inFlight.ok && inFlight.value.Active) break;
                await new Promise((resolve) => setTimeout(resolve, 5));
                inFlight = await api.getOutdatedScanProgressAsync({ ScanId: scanId });
            }

            assert.ok(inFlight.ok);
            assert.strictEqual(inFlight.value.Active, true);
            assert.match(inFlight.value.Stage, /Resolving package sources|Reading project files|Parsing projects/);

            releaseFind!();
            const result = await scan;
            assert.ok(result.ok);

            const finished = await api.getOutdatedScanProgressAsync({ ScanId: scanId });
            assert.ok(finished.ok);
            assert.strictEqual(finished.value.Active, false);
        });

        test('keeps framework-scoped CPM resolutions when package has no single version', async () => {
            const uri = makeProjectUri('/ws/A.csproj');
            sandbox.stub(vscode.workspace, 'findFiles').resolves([uri]);

            const project = {
                Name: 'A',
                Path: '/ws/A.csproj',
                CpmEnabled: true,
                Packages: [{
                    Id: 'Newtonsoft.Json',
                    Version: '',
                    IsPinned: false,
                    CpmResolutions: [
                        { Tfm: 'net10.0', Version: '1.0.0', Condition: 'net10', ConditionLabel: 'net10.0', Matched: true },
                        { Tfm: 'net11.0', Version: '2.0.0', Condition: 'net11', ConditionLabel: 'net11.0', Matched: true },
                    ],
                }],
            } as unknown as Project;

            stubProjectParsing(() => project);
            setupNugetApi('3.0.0');

            const api = createHostAPI();
            const result = await api.getOutdatedPackagesAsync({ ForceReload: false, Prerelease: false });

            assert.ok(result.ok);
            assert.strictEqual(result.value.Packages.length, 2);
            assert.deepStrictEqual(
                result.value.Packages.map((pkg) => [pkg.CpmFramework, pkg.InstalledVersion]).sort((a, b) => a.join("\0").localeCompare(b.join("\0"))),
                [['net10.0', '1.0.0'], ['net11.0', '2.0.0']]
            );
        });

        test('does not report package as outdated when all projects are already at latest', async () => {
            const uriA = makeProjectUri('/ws/A.csproj');
            sandbox.stub(vscode.workspace, 'findFiles').resolves([uriA]);

            stubProjectParsing(() => makeProject('A', '/ws/A.csproj', '2.0.0'));

            setupNugetApi('2.0.0');

            const api = createHostAPI();
            const result = await api.getOutdatedPackagesAsync({ ForceReload: false, Prerelease: false });

            assert.ok(result.ok);
            assert.strictEqual(result.value.Packages.length, 0);
        });

        test('reports package as outdated when installed version is prerelease and latest is stable', async () => {
            // 1.0.0-beta should be treated as less than 1.0.0 (NuGet SemVer)
            const uri = makeProjectUri('/ws/A.csproj');
            sandbox.stub(vscode.workspace, 'findFiles').resolves([uri]);

            stubProjectParsing(() => makeProject('A', '/ws/A.csproj', '1.0.0-beta'));

            setupNugetApi('1.0.0');

            const api = createHostAPI();
            const result = await api.getOutdatedPackagesAsync({ ForceReload: false, Prerelease: false });

            assert.ok(result.ok);
            assert.strictEqual(result.value.Packages.length, 1);
            assert.strictEqual(result.value.Packages[0]!.InstalledVersion, '1.0.0-beta');
            assert.strictEqual(result.value.Packages[0]!.LatestVersion, '1.0.0');
        });

        test('shares one core parse and one scan across three concurrent callers', async () => {
            // The badge, the packages view and the Updates tab all ask at activation; they must
            // not each run their own discovery + parse.
            const uris = [makeProjectUri('/ws/A.csproj'), makeProjectUri('/ws/B.csproj')];
            let releaseDiscovery: (() => void) | undefined;
            const discoveryGate = new Promise<void>((resolve) => { releaseDiscovery = resolve; });
            sandbox.stub(vscode.workspace, 'findFiles').callsFake(async () => {
                await discoveryGate;
                return uris;
            });
            stubProjectParsing((projectPath) =>
                projectPath === '/ws/A.csproj'
                    ? makeProject('A', '/ws/A.csproj', '1.0.0')
                    : makeProject('B', '/ws/B.csproj', '2.0.0')
            );
            setupNugetApi('2.0.0');

            const api = createHostAPI();
            const scans = [
                api.getOutdatedPackagesAsync({ ForceReload: false, Prerelease: false, ScanId: 'scan-1' }),
                api.getOutdatedPackagesAsync({ ForceReload: false, Prerelease: false, ScanId: 'scan-2' }),
                api.getOutdatedPackagesAsync({ ForceReload: false, Prerelease: false, ScanId: 'scan-3' }),
            ];
            // Hold discovery open until every caller has had a turn to attach.
            setTimeout(() => releaseDiscovery!(), 0);
            const results = await Promise.all(scans);

            for (const result of results) {
                assert.ok(result.ok);
                assert.strictEqual(result.value.Packages.length, 1);
            }
            assert.strictEqual(coreCallsTo('getProjects').length, 1);
        });

        test('forwards the core parse progress into the scan report', async () => {
            const uris = [makeProjectUri('/ws/A.csproj'), makeProjectUri('/ws/B.csproj')];
            sandbox.stub(vscode.workspace, 'findFiles').resolves(uris);
            stubProjectParsing((projectPath) =>
                projectPath === '/ws/A.csproj'
                    ? makeProject('A', '/ws/A.csproj', '1.0.0')
                    : makeProject('B', '/ws/B.csproj', '2.0.0')
            );
            setupNugetApi('2.0.0');

            const reported: Array<{ stage: string; percent: number }> = [];
            sandbox.stub(ScanProgress, 'Report').callsFake((_scanId, stage, percent) => {
                reported.push({ stage, percent });
            });

            const api = createHostAPI();
            const result = await api.getOutdatedPackagesAsync({
                ForceReload: false,
                Prerelease: false,
                ScanId: 'scan-parse-progress',
            });

            assert.ok(result.ok);
            const parseStages = reported.filter((entry) => entry.stage.startsWith('Parsing projects ('));
            assert.deepStrictEqual(
                parseStages.map((entry) => entry.stage),
                ['Parsing projects (1/2)…', 'Parsing projects (2/2)…']
            );
            // The core's completed/total drive the 4-30% slice the parse owns in the scan.
            assert.strictEqual(parseStages[1]!.percent, 30);
        });

        test('reports a cancelled caller as a cancel instead of a scan failure', async () => {
            // `RpcHost` aborts the handler's signal when the webview cancels the request; the
            // shared scan keeps running, so nothing failed and nothing is logged at ERROR.
            const controller = new AbortController();
            controller.abort();
            const errorLog = Logger.error as unknown as sinon.SinonStub;

            const result = await createHostAPI().getOutdatedPackagesAsync(
                { Prerelease: false },
                controller.signal
            );

            assert.ok(!result.ok);
            assert.strictEqual(result.error, 'The request was cancelled.');
            assert.strictEqual(errorLog.callCount, 0);
        });

        test('keys a view scan over every project as the badge scan so one run answers both', async () => {
            const uris = [makeProjectUri('/ws/A.csproj'), makeProjectUri('/ws/B.csproj')];
            sandbox.stub(vscode.workspace, 'findFiles').resolves(uris);
            stubProjectParsing((projectPath) =>
                projectPath === '/ws/A.csproj'
                    ? makeProject('A', '/ws/A.csproj', '1.0.0')
                    : makeProject('B', '/ws/B.csproj', '2.0.0')
            );
            const sourceApi = setupNugetApi('2.0.0');

            const api = createHostAPI();
            // Prime the shared snapshot the way the project tree does: only then do the views know
            // every project file, which is what lets their project list collapse to the badge's.
            const projects = await api.getProjectsAsync({});
            assert.ok(projects.ok);
            assert.strictEqual(coreCallsTo('getProjects').length, 1);

            const [badge, view] = await Promise.all([
                // The badge: no ProjectPaths.
                api.getOutdatedPackagesAsync({ Prerelease: false }),
                // The views: every discovered project path.
                api.getOutdatedPackagesAsync({
                    Prerelease: false,
                    ProjectPaths: projects.value.Projects.map((project) => project.Path),
                }),
            ]);

            assert.ok(badge.ok);
            assert.ok(view.ok);
            // One scan and one parse for both: the view attached to the badge's run.
            assert.strictEqual(coreCallsTo('getProjects').length, 1);
            assert.strictEqual(sourceApi.GetPackagesAsync.callCount, 1);
            assert.strictEqual(badge.value.Packages.length, 1);
            assert.deepStrictEqual(view.value.Packages.map((pkg) => pkg.Id), ['Newtonsoft.Json']);
        });

        test('serves the persisted scan when PreferCache is set', async () => {
            const uri = makeProjectUri('/ws/A.csproj');
            const findFiles = sandbox.stub(vscode.workspace, 'findFiles').resolves([uri]);
            const parseStub = stubProjectParsing(() => makeProject('A', '/ws/A.csproj', '1.0.0'));
            setupNugetApi('2.0.0');

            let stored: unknown;
            const memento = {
                get: <T>(_key: string, defaultValue?: T): T | undefined => (stored as T | undefined) ?? defaultValue,
                update: async (_key: string, value: unknown) => { stored = value; },
                keys: () => [],
                setKeysForSync: () => undefined,
            } as unknown as vscode.Memento;
            const context = { workspaceState: memento } as unknown as vscode.ExtensionContext;

            const live = await createHostAPI(context).getOutdatedPackagesAsync({ ForceReload: false, Prerelease: false });
            assert.ok(live.ok);
            assert.strictEqual(live.value.Packages.length, 1);

            findFiles.rejects(new Error('the cache path must not scan the workspace'));
            parseStub.rejects(new Error('the cache path must not parse projects'));

            const cached = await createHostAPI(context).getOutdatedPackagesAsync({ Prerelease: false, PreferCache: true });
            assert.ok(cached.ok);
            assert.strictEqual(cached.value.FromCache, true);
            assert.strictEqual(cached.value.Packages.length, 1);
            assert.ok(cached.value.ScannedAt);

            const otherFilter = await createHostAPI(context).getOutdatedPackagesAsync({ Prerelease: true, PreferCache: true });
            assert.ok(otherFilter.ok);
            assert.strictEqual(otherFilter.value.Packages.length, 0);
        });

        test('a successful update hides the pre-update scan from a PreferCache read', async () => {
            const uri = makeProjectUri('/ws/A.csproj');
            sandbox.stub(vscode.workspace, 'findFiles').resolves([uri]);
            stubProjectParsing(() => makeProject('A', '/ws/A.csproj', '1.0.0'));
            setupNugetApi('2.0.0');

            let stored: unknown;
            const memento = {
                get: <T>(_key: string, defaultValue?: T): T | undefined => (stored as T | undefined) ?? defaultValue,
                update: async (_key: string, value: unknown) => { stored = value; },
                keys: () => [],
                setKeysForSync: () => undefined,
            } as unknown as vscode.Memento;
            const context = { workspaceState: memento } as unknown as vscode.ExtensionContext;

            const live = await createHostAPI(context).getOutdatedPackagesAsync({ ForceReload: false, Prerelease: false });
            assert.ok(live.ok);
            assert.strictEqual(live.value.Packages.length, 1, 'the live scan is persisted for the next activation');

            // A non-CPM single update: the write and the restore are `dotnet add package` / `dotnet restore`.
            sandbox.stub(CpmReader, 'FindCpmFilePathAsync').resolves(null);
            sandbox.stub(CpmReader, 'GetFrameworkPackageMapAsync').resolves(null);
            sandbox.stub(TaskExecutorDefault, 'ExecuteCommandAsync').resolves();

            const update = await createHostAPI(context).updateProjectAsync({
                ProjectPath: '/ws/A.csproj',
                PackageId: 'Newtonsoft.Json',
                Version: '2.0.0',
                Type: 'UPDATE',
            });
            assert.ok(update.ok, update.ok ? '' : update.error);

            // The scan taken before the update must not be repainted as if it were current.
            const cached = await createHostAPI(context).getOutdatedPackagesAsync({ Prerelease: false, PreferCache: true });
            assert.ok(cached.ok);
            assert.strictEqual(cached.value.FromCache, true);
            assert.strictEqual(cached.value.Packages.length, 0);
        });

        // ---- Framework-compatibility gate over the Updates scan ----

        type CompatVerdict = { Compatible: boolean; Known: boolean };

        /** MediaElement-shaped feed: one package, given versions, explicit compatibility verdicts. */
        function stubCompatibilityFeed(
            packageId: string,
            versions: string[],
            verdicts: Record<string, CompatVerdict>
        ): void {
            const highest = [...versions].sort().slice(-1)[0]!;
            const mockApi = {
                GetPackagesAsync: sandbox.stub().resolves({
                    data: [{
                        Name: packageId,
                        Id: packageId,
                        Version: highest,
                        Versions: versions.map((version) => ({ Version: version, Id: '' })),
                    }],
                }),
                GetVersionCompatibilityAsync: sandbox.stub().callsFake(
                    async (_id: string, _frameworks: string[], requested: string[]) => ({
                        data: requested.map((version) => ({
                            Version: version,
                            Compatible: verdicts[version]?.Compatible ?? true,
                            Known: verdicts[version]?.Known ?? false,
                        })),
                    })
                ),
            };
            sandbox.stub(nugetApiFactory, 'GetSourceApiAsync').resolves(
                mockApi as unknown as Awaited<ReturnType<typeof nugetApiFactory.GetSourceApiAsync>>
            );
        }

        function stubMediaProject(version: string): void {
            sandbox.stub(vscode.workspace, 'findFiles').resolves([makeProjectUri('/ws/app.csproj')]);
            stubProjectParsing(() => ({
                Name: 'app',
                Path: '/ws/app.csproj',
                CpmEnabled: false,
                TargetFrameworks: ['net10.0'],
                Packages: [{
                    Id: 'CommunityToolkit.Maui.MediaElement',
                    Version: version,
                    IsPinned: false,
                }],
            } as unknown as Project));
        }

        test('does not offer a cross-major version whose frameworks cannot serve the row (reported bug)', async () => {
            stubMediaProject('11.0.0');
            stubCompatibilityFeed(
                'CommunityToolkit.Maui.MediaElement',
                ['11.0.0', '12.0.0'],
                { '12.0.0': { Compatible: false, Known: true } }
            );

            const api = createHostAPI();
            const result = await api.getOutdatedPackagesAsync({ ForceReload: false, Prerelease: false });
            assert.ok(result.ok);

            const row = result.value.Packages.find(
                (pkg) => pkg.Id === 'CommunityToolkit.Maui.MediaElement'
            );
            assert.strictEqual(row, undefined, 'a net10.0 row must not be offered a net11.0-only 12.0.0');
        });

        test('offers a cross-major version that is compatible with the row framework', async () => {
            stubMediaProject('11.0.0');
            stubCompatibilityFeed(
                'CommunityToolkit.Maui.MediaElement',
                ['11.0.0', '12.0.0'],
                { '12.0.0': { Compatible: true, Known: true } }
            );

            const api = createHostAPI();
            const result = await api.getOutdatedPackagesAsync({ ForceReload: false, Prerelease: false });
            assert.ok(result.ok);

            const row = result.value.Packages.find(
                (pkg) => pkg.Id === 'CommunityToolkit.Maui.MediaElement'
            );
            assert.ok(row, 'a compatible cross-major version is still offered');
            assert.strictEqual(row!.LatestVersion, '12.0.0');
        });

        test('fails open when the feed publishes no framework data (Known:false)', async () => {
            stubMediaProject('11.0.0');
            stubCompatibilityFeed(
                'CommunityToolkit.Maui.MediaElement',
                ['11.0.0', '12.0.0'],
                { '12.0.0': { Compatible: true, Known: false } }
            );

            const api = createHostAPI();
            const result = await api.getOutdatedPackagesAsync({ ForceReload: false, Prerelease: false });
            assert.ok(result.ok);

            const row = result.value.Packages.find(
                (pkg) => pkg.Id === 'CommunityToolkit.Maui.MediaElement'
            );
            assert.ok(row, 'unknown compatibility must never hide an update');
            assert.strictEqual(row!.LatestVersion, '12.0.0');
        });
    });

    // ----------------------------------------------------------------
    // outdatedScan job
    // ----------------------------------------------------------------
    suite('outdatedScan job', () => {
        function makeProjectUri(fsPath: string): vscode.Uri {
            return { fsPath } as vscode.Uri;
        }

        function makeProject(name: string, projectPath: string, version: string): Project {
            return {
                Name: name,
                Path: projectPath,
                CpmEnabled: false,
                Packages: [{ Id: 'Newtonsoft.Json', Version: version, IsPinned: false }],
            } as unknown as Project;
        }

        function setupNugetApi(latestVersion: string): sinon.SinonStub {
            const mockApi = {
                GetPackagesAsync: sandbox.stub().resolves({
                    data: [{ Name: 'Newtonsoft.Json', Id: 'Newtonsoft.Json', Version: latestVersion }],
                }),
            };
            sandbox.stub(nugetApiFactory, 'GetSourceApiAsync').resolves(
                mockApi as unknown as Awaited<ReturnType<typeof nugetApiFactory.GetSourceApiAsync>>
            );
            return mockApi.GetPackagesAsync;
        }

        function outdatedStatus(status: Result<GetJobResponse>) {
            assert.ok(status.ok, status.ok ? '' : status.error);
            if (status.value.Kind !== 'outdatedScan') {
                throw new Error(`Unexpected job kind: ${status.value.Kind}`);
            }
            return status.value;
        }

        setup(() => {
            sandbox.stub(vscode.workspace, 'workspaceFolders').value([{ uri: { fsPath: '/ws' } }]);
            sandbox.stub(NuGetConfigResolver, 'GetSourcesAndDecodePasswordsAsync').resolves([
                { Name: 'nuget.org', Url: 'https://api.nuget.org/v3/index.json' },
            ]);
        });

        teardown(() => {
            OperationJobs.Reset();
        });

        test('completes a job with the scan response', async () => {
            sandbox.stub(vscode.workspace, 'findFiles').resolves([
                makeProjectUri('/ws/A.csproj'),
                makeProjectUri('/ws/B.csproj'),
            ]);
            stubProjectParsing((projectPath) => (
                projectPath === '/ws/A.csproj'
                    ? makeProject('A', '/ws/A.csproj', '1.0.0')
                    : makeProject('B', '/ws/B.csproj', '2.0.0')
            ));
            setupNugetApi('2.0.0');

            const api = createHostAPI();
            const started = await api.startOutdatedScanAsync({ ForceReload: false, Prerelease: false });
            assert.ok(started.ok, started.ok ? '' : started.error);

            const status = outdatedStatus(await waitForJobAsync(api, started.value.JobId));

            assert.strictEqual(status.State, 'completed');
            assert.strictEqual(status.Percent, 100);
            assert.strictEqual(status.Response?.Packages.length, 1);
            assert.strictEqual(status.Response?.Packages[0]!.Id, 'Newtonsoft.Json');
            assert.strictEqual(status.Response?.Packages[0]!.InstalledVersion, '1.0.0');
        });

        test('reports the scan stage and percent on the job', async () => {
            let releaseDiscovery: (() => void) | undefined;
            const discoveryGate = new Promise<void>((resolve) => { releaseDiscovery = resolve; });
            sandbox.stub(vscode.workspace, 'findFiles').callsFake(async () => {
                await discoveryGate;
                return [makeProjectUri('/ws/A.csproj')];
            });
            stubProjectParsing(() => makeProject('A', '/ws/A.csproj', '1.0.0'));
            setupNugetApi('2.0.0');

            const api = createHostAPI();
            const started = await api.startOutdatedScanAsync({ Prerelease: false });
            assert.ok(started.ok, started.ok ? '' : started.error);

            let status = await api.getJobAsync({ JobId: started.value.JobId });
            for (let i = 0; i < 400; i += 1) {
                // The scan reports "Reading project files…" and then "Parsing projects…"; the
                // discovery gate holds the latter, so that is the stage to observe.
                if (status.ok && status.value.Stage === 'Parsing projects…') break;
                await new Promise((resolve) => setTimeout(resolve, 5));
                status = await api.getJobAsync({ JobId: started.value.JobId });
            }

            assert.ok(status.ok);
            assert.strictEqual(status.value.Kind, 'outdatedScan');
            assert.strictEqual(status.value.Stage, 'Parsing projects…');
            assert.strictEqual(status.value.Percent, 4);

            releaseDiscovery!();
            const finished = outdatedStatus(await waitForJobAsync(api, started.value.JobId));
            assert.strictEqual(finished.State, 'completed');
            assert.strictEqual(finished.Response?.Packages.length, 1);
        });

        test('two concurrent jobs share one scan and both get the response', async () => {
            let releaseDiscovery: (() => void) | undefined;
            const discoveryGate = new Promise<void>((resolve) => { releaseDiscovery = resolve; });
            sandbox.stub(vscode.workspace, 'findFiles').callsFake(async () => {
                await discoveryGate;
                return [makeProjectUri('/ws/A.csproj'), makeProjectUri('/ws/B.csproj')];
            });
            stubProjectParsing((projectPath) => (
                projectPath === '/ws/A.csproj'
                    ? makeProject('A', '/ws/A.csproj', '1.0.0')
                    : makeProject('B', '/ws/B.csproj', '2.0.0')
            ));
            const getPackages = setupNugetApi('2.0.0');

            const api = createHostAPI();
            const first = await api.startOutdatedScanAsync({ Prerelease: false });
            const second = await api.startOutdatedScanAsync({ Prerelease: false });
            assert.ok(first.ok && second.ok);
            if (!first.ok || !second.ok) return;

            // Hold discovery open until both jobs have had a turn to attach to the run.
            setTimeout(() => releaseDiscovery!(), 0);

            const statuses = await Promise.all([
                waitForJobAsync(api, first.value.JobId),
                waitForJobAsync(api, second.value.JobId),
            ]);

            for (const status of statuses) {
                const job = outdatedStatus(status);
                assert.strictEqual(job.State, 'completed');
                assert.strictEqual(job.Response?.Packages.length, 1);
            }
            assert.strictEqual(coreCallsTo('getProjects').length, 1, 'one parse for both jobs');
            assert.strictEqual(getPackages.callCount, 1, 'one feed walk for both jobs');
        });

        test('cancels the job without failing the scan', async () => {
            let releaseDiscovery: (() => void) | undefined;
            const discoveryGate = new Promise<void>((resolve) => { releaseDiscovery = resolve; });
            sandbox.stub(vscode.workspace, 'findFiles').callsFake(async () => {
                await discoveryGate;
                return [makeProjectUri('/ws/A.csproj')];
            });
            stubProjectParsing(() => makeProject('A', '/ws/A.csproj', '1.0.0'));
            setupNugetApi('2.0.0');

            const api = createHostAPI();
            const started = await api.startOutdatedScanAsync({ Prerelease: false });
            assert.ok(started.ok, started.ok ? '' : started.error);
            if (!started.ok) return;

            // Wait until the scan is really running before cancelling it.
            let status = await api.getJobAsync({ JobId: started.value.JobId });
            for (let i = 0; i < 400; i += 1) {
                if (status.ok && status.value.Stage === 'Parsing projects…') break;
                await new Promise((resolve) => setTimeout(resolve, 5));
                status = await api.getJobAsync({ JobId: started.value.JobId });
            }

            const cancelled = await api.cancelJobAsync({ JobId: started.value.JobId });
            assert.ok(cancelled.ok);

            const finished = outdatedStatus(await waitForJobAsync(api, started.value.JobId));
            assert.strictEqual(finished.State, 'cancelled', 'a cancel is not a scan failure');

            // The shared scan kept running: releasing discovery lets it finish and warm the cache,
            // so the next caller does not start over.
            releaseDiscovery!();
            const again = await api.getOutdatedPackagesAsync({ Prerelease: false });
            assert.ok(again.ok);
            assert.strictEqual(again.value.Packages.length, 1);
            assert.strictEqual(coreCallsTo('getProjects').length, 1, 'the cancelled scan still warmed the cache');
        });

        test('fails the job when the scan really fails', async () => {
            sandbox.stub(vscode.workspace, 'findFiles').rejects(new Error('discovery exploded'));

            const api = createHostAPI();
            const started = await api.startOutdatedScanAsync({ Prerelease: false });
            assert.ok(started.ok, started.ok ? '' : started.error);

            const status = outdatedStatus(await waitForJobAsync(api, started.value.JobId));

            assert.strictEqual(status.State, 'failed');
            assert.match(status.Error ?? '', /Failed to check for outdated packages/);
        });
    });

    test('cleanup ignores projects under .ai scratch directories', async () => {
        const fake = { fsPath: '/ws/.ai/tmp/fakesrc/fake.csproj' } as vscode.Uri;
        const real = { fsPath: '/ws/Real.csproj' } as vscode.Uri;
        sandbox.stub(vscode.workspace, 'getConfiguration').returns({
            get: () => undefined,
        } as unknown as vscode.WorkspaceConfiguration);
        sandbox.stub(vscode.workspace, 'findFiles').callsFake(async (pattern: vscode.GlobPattern) =>
            String(pattern).includes('Directory.Packages.props') ? [] : [fake, real]
        );
        const parseStub = stubProjectParsing((projectPath) =>
            projectPath === fake.fsPath
                ? null
                : ({ Name: 'Real', Path: real.fsPath, Packages: [] } as unknown as Project)
        );

        const api = createHostAPI();
        const result = await api.getCleanupReportAsync({});

        assert.ok(result.ok);
        assert.strictEqual(parseStub.callCount, 1);
        assert.ok(!JSON.stringify(parseStub.firstCall.args[1]).includes('fake.csproj'));
    });

    // ----------------------------------------------------------------
    // CPM multi-framework projects
    // ----------------------------------------------------------------
    suite('CPM multi-framework projects', () => {
        /** Points findFiles at the given csproj paths, ignoring solution files. */
        function stubProjectFiles(paths: string[]): void {
            const uris = paths.map((fsPath) => ({ fsPath }) as vscode.Uri);
            sandbox.stub(vscode.workspace, 'findFiles').callsFake(async (pattern: vscode.GlobPattern) =>
                String(pattern).includes('sln') ? [] : uris
            );
        }

        /** Stubs a single configured source. */
        function stubSingleSource(): void {
            sandbox.stub(NuGetConfigResolver, 'GetSourcesAndDecodePasswordsAsync').resolves([
                { Name: 'nuget.org', Url: 'https://api.nuget.org/v3/index.json' },
            ]);
        }

        /**
         * Stubs the outdated feed to publish the given versions (any order) for one package.
         * Versions listed in `incompatible` report a proven-incompatible framework verdict;
         * everything else is unknown (`Known:false`, fail open).
         */
        function stubOutdatedFeed(packageId: string, versions: string[], incompatible: string[] = []): void {
            const highest = [...versions].sort().slice(-1)[0]!;
            const mockApi = {
                GetPackagesAsync: sandbox.stub().resolves({
                    data: [{
                        Name: packageId,
                        Id: packageId,
                        Version: highest,
                        Versions: versions.map((version) => ({ Version: version, Id: '' })),
                    }],
                }),
                GetVersionCompatibilityAsync: sandbox.stub().callsFake(
                    async (_id: string, _frameworks: string[], requested: string[]) => ({
                        data: requested.map((version) => (incompatible.includes(version)
                            ? { Version: version, Compatible: false, Known: true }
                            : { Version: version, Compatible: true, Known: false })),
                    })
                ),
            };
            sandbox.stub(nugetApiFactory, 'GetSourceApiAsync').resolves(
                mockApi as unknown as Awaited<ReturnType<typeof nugetApiFactory.GetSourceApiAsync>>
            );
        }

        /** Stubs workspace.configuration so getSetting returns the given overrides. */
        function stubConfig(overrides: Record<string, unknown> = {}): void {
            const get = sandbox.stub().callsFake((key: string) => overrides[key]);
            sandbox.stub(vscode.workspace, 'getConfiguration').returns(
                { get } as unknown as vscode.WorkspaceConfiguration
            );
        }

        /** Two projects, net10 and net11, each resolving Microsoft.Extensions.Logging on its line. */
        function stubNet10Net11Logging(): void {
            stubProjectFiles(['/ws/net10.csproj', '/ws/net11.csproj']);
            stubProjectParsing((projectPath) => {
                const net11 = projectPath.includes('net11');
                const tfm = net11 ? 'net11.0' : 'net10.0';
                const version = net11 ? '11.0.0-rc.2.26504.105' : '10.0.13';
                return {
                    Path: projectPath,
                    Name: path.basename(projectPath),
                    CpmEnabled: true,
                    TargetFrameworks: [tfm],
                    TfmSource: 'msbuild',
                    Packages: [{
                        Id: 'Microsoft.Extensions.Logging',
                        Version: version,
                        IsPinned: false,
                        VersionSource: 'central',
                        CpmFramework: net11 ? undefined : 'not net11.0',
                        CpmResolutions: [{
                            Tfm: tfm,
                            Version: version,
                            Condition: net11 ? "$(TargetFramework.StartsWith('net11.0'))" : "!$(TargetFramework.StartsWith('net11.0'))",
                            ConditionLabel: net11 ? 'net11.0' : 'not net11.0',
                            Matched: true,
                        }],
                    }],
                } as Project;
            });
        }

        test('keeps framework lines separate when grouping inconsistencies', async () => {
            const projects = [
                { name: 'net10-a', condition: "net", tfm: 'net10.0', version: '1.0.0' },
                { name: 'net10-b', condition: "net", tfm: 'net10.0', version: '1.1.0' },
                { name: 'net11-a', condition: "net", tfm: 'net11.0', version: '2.0.0' },
            ];
            const uris = projects.map((p) => ({ fsPath: `/ws/${p.name}.csproj` }) as vscode.Uri);

            sandbox.stub(vscode.workspace, 'findFiles').resolves(uris);
            stubProjectParsing((projectPath) => {
                const name = path.basename(projectPath, '.csproj');
                const fixture = projects.find((p) => p.name === name);
                if (!fixture) return null;
                return {
                    Path: projectPath,
                    Name: fixture.name,
                    CpmEnabled: true,
                    Packages: [{
                        Id: 'Pkg.Line',
                        Version: fixture.version,
                        IsPinned: false,
                        VersionSource: 'central',
                        CpmResolutions: [{
                            Tfm: fixture.tfm,
                            Version: fixture.version,
                            Condition: fixture.condition,
                            ConditionLabel: fixture.condition,
                            Matched: true,
                        }],
                    }],
                } as Project;
            });

            const configStub = { get: sandbox.stub() };
            configStub.get.withArgs('excludeGlobs').returns([]);
            configStub.get.withArgs('extraTargetFrameworks').returns([]);
            configStub.get.withArgs('frameworkAlignedPackages').returns([]);
            sandbox.stub(vscode.workspace, 'getConfiguration').returns(configStub as unknown as vscode.WorkspaceConfiguration);

            const api = createHostAPI();
            const result = await api.getInconsistentPackagesAsync({});
            assert.ok(result.ok);

            const inconsistent = result.value.Packages.find((pkg) => pkg.Id === 'Pkg.Line');
            assert.ok(inconsistent, 'the net10 line is inconsistent');
            assert.strictEqual(inconsistent!.Versions.length, 2);
            assert.ok(
                inconsistent!.Versions.every((version) => version.CpmFramework === 'net10.0'),
                'the net11 line must not be merged into the net10 card'
            );
        });

        test('reports one outdated row per TFM with version-aligned latest', async () => {
            const uris = [
                { fsPath: '/ws/net10.csproj' } as vscode.Uri,
                { fsPath: '/ws/net11.csproj' } as vscode.Uri,
            ];
            sandbox.stub(vscode.workspace, 'findFiles').callsFake(async (pattern: vscode.GlobPattern) =>
                String(pattern).includes('sln') ? [] : uris
            );

            // The core supplies the per-TFM resolutions; this test covers the host's row shaping.
            stubProjectParsing((projectPath) => {
                const net11 = projectPath.includes('net11');
                const tfm = net11 ? 'net11.0' : 'net10.0';
                const version = net11 ? '11.0.0-rc.2.26504.105' : '10.0.13';
                return {
                    Path: projectPath,
                    Name: path.basename(projectPath),
                    CpmEnabled: true,
                    TargetFrameworks: [tfm],
                    TfmSource: 'msbuild',
                    Packages: [{
                        Id: 'Microsoft.Extensions.Logging',
                        Version: version,
                        IsPinned: false,
                        VersionSource: 'central',
                        CpmFramework: net11 ? undefined : 'not net11.0',
                        CpmResolutions: [{
                            Tfm: tfm,
                            Version: version,
                            Condition: net11 ? "$(TargetFramework.StartsWith('net11.0'))" : "!$(TargetFramework.StartsWith('net11.0'))",
                            ConditionLabel: net11 ? 'net11.0' : 'not net11.0',
                            Matched: true,
                        }],
                    }],
                } as Project;
            });

            sandbox.stub(NuGetConfigResolver, 'GetSourcesAndDecodePasswordsAsync').resolves([
                { Name: 'nuget.org', Url: 'https://api.nuget.org/v3/index.json' },
            ]);

            const mockApi = {
                GetPackagesAsync: sandbox.stub().resolves({
                    data: [{
                        Name: 'Microsoft.Extensions.Logging',
                        Id: 'Microsoft.Extensions.Logging',
                        Version: '11.0.0-rc.3',
                        Versions: [
                            { Version: '10.0.14', Id: '' },
                            { Version: '11.0.0-rc.3', Id: '' },
                        ],
                    }],
                }),
            };
            sandbox.stub(nugetApiFactory, 'GetSourceApiAsync').resolves(
                mockApi as unknown as Awaited<ReturnType<typeof nugetApiFactory.GetSourceApiAsync>>
            );

            const api = createHostAPI();
            const result = await api.getOutdatedPackagesAsync({ ForceReload: false, Prerelease: true });
            assert.ok(result.ok);

            const loggingRows = result.value.Packages.filter(
                (pkg) => pkg.Id === 'Microsoft.Extensions.Logging'
            );
            assert.strictEqual(loggingRows.length, 2, 'one row per framework line');

            const net10Row = loggingRows.find((pkg) => pkg.CpmFramework === 'net10.0')!;
            assert.ok(net10Row);
            assert.strictEqual(net10Row.InstalledVersion, '10.0.13');
            assert.strictEqual(net10Row.LatestVersion, '10.0.14', 'stays on the net10 major line');
            assert.strictEqual(net10Row.LatestOverallVersion, undefined, 'multi-major + override off suppresses the overall version');
            assert.strictEqual(net10Row.CpmConditionLabel, 'not net11.0');

            const net11Row = loggingRows.find((pkg) => pkg.CpmFramework === 'net11.0')!;
            assert.ok(net11Row);
            assert.strictEqual(net11Row.InstalledVersion, '11.0.0-rc.2.26504.105');
            assert.strictEqual(net11Row.LatestVersion, '11.0.0-rc.3');
            assert.strictEqual(net11Row.LatestOverallVersion, undefined);
        });
        test('offers the overall latest as the secondary action when the major override is enabled', async () => {
            stubNet10Net11Logging();
            stubSingleSource();
            stubOutdatedFeed('Microsoft.Extensions.Logging', ['10.0.14', '11.0.0-rc.3']);
            stubConfig({ allowMajorVersionOverride: true });

            const api = createHostAPI();
            const result = await api.getOutdatedPackagesAsync({ ForceReload: false, Prerelease: true });
            assert.ok(result.ok);

            const net10Row = result.value.Packages.find(
                (pkg) => pkg.Id === 'Microsoft.Extensions.Logging' && pkg.CpmFramework === 'net10.0'
            )!;
            assert.ok(net10Row);
            assert.strictEqual(net10Row.LatestVersion, '10.0.14');
            assert.strictEqual(net10Row.LatestOverallVersion, '11.0.0-rc.3');
        });

        test('hides the net10 update row when only a cross-major version is newer and the override is off', async () => {
            stubNet10Net11Logging();
            stubSingleSource();
            stubOutdatedFeed('Microsoft.Extensions.Logging', ['10.0.13', '11.0.0-rc.3']);
            stubConfig();

            const api = createHostAPI();
            const result = await api.getOutdatedPackagesAsync({ ForceReload: false, Prerelease: true });
            assert.ok(result.ok);

            const net10Row = result.value.Packages.find(
                (pkg) => pkg.Id === 'Microsoft.Extensions.Logging' && pkg.CpmFramework === 'net10.0'
            );
            assert.strictEqual(net10Row, undefined, 'no net10 row and no LatestOverallVersion');
        });

        test('caps a shared unconditional resolution to the lowest major of its projects', async () => {
            stubProjectFiles(['/ws/shared.csproj']);
            stubProjectParsing(() => ({
                Path: '/ws/shared.csproj',
                Name: 'shared',
                CpmEnabled: true,
                TargetFrameworks: ['net8.0', 'net10.0'],
                TfmSource: 'msbuild',
                Packages: [{
                    Id: 'Microsoft.Extensions.Logging',
                    Version: '8.0.5',
                    IsPinned: false,
                    VersionSource: 'central',
                    CpmResolutions: [{
                        Tfm: '',
                        Version: '8.0.5',
                        Condition: '',
                        ConditionLabel: '',
                        Matched: true,
                    }],
                }],
            } as Project));
            stubSingleSource();
            stubOutdatedFeed('Microsoft.Extensions.Logging', ['8.0.6', '10.0.1', '11.0.0-rc.1']);
            stubConfig();

            const api = createHostAPI();
            const result = await api.getOutdatedPackagesAsync({ ForceReload: false, Prerelease: true });
            assert.ok(result.ok);

            const row = result.value.Packages.find((pkg) => pkg.Id === 'Microsoft.Extensions.Logging')!;
            assert.ok(row);
            assert.strictEqual(row.LatestVersion, '8.0.6', 'stays on the net8 lane of a shared row');
        });

        test('keeps the cross-major fallback in a single-major scope', async () => {
            stubProjectFiles(['/ws/app.csproj']);
            stubProjectParsing(() => ({
                Path: '/ws/app.csproj',
                Name: 'app',
                CpmEnabled: false,
                TargetFrameworks: ['net8.0'],
                Packages: [{ Id: 'Microsoft.Extensions.Logging', Version: '8.0.5', IsPinned: false }],
            } as unknown as Project));
            stubSingleSource();
            stubOutdatedFeed('Microsoft.Extensions.Logging', ['8.0.5', '10.0.0']);
            stubConfig();

            const api = createHostAPI();
            const result = await api.getOutdatedPackagesAsync({ ForceReload: false, Prerelease: false });
            assert.ok(result.ok);

            const row = result.value.Packages.find((pkg) => pkg.Id === 'Microsoft.Extensions.Logging')!;
            assert.ok(row);
            assert.strictEqual(row.LatestVersion, '10.0.0', 'single-major scope may still cross majors');
        });

        test('suppresses the overall latest when the override is on but the overall version is uninstallable', async () => {
            stubNet10Net11Logging();
            stubSingleSource();
            stubOutdatedFeed('Microsoft.Extensions.Logging', ['10.0.14', '11.0.0-rc.3'], ['11.0.0-rc.3']);
            stubConfig({ allowMajorVersionOverride: true });

            const api = createHostAPI();
            const result = await api.getOutdatedPackagesAsync({ ForceReload: false, Prerelease: true });
            assert.ok(result.ok);

            const net10Row = result.value.Packages.find(
                (pkg) => pkg.Id === 'Microsoft.Extensions.Logging' && pkg.CpmFramework === 'net10.0'
            )!;
            assert.ok(net10Row, 'the lane version keeps the row visible');
            assert.strictEqual(net10Row.LatestVersion, '10.0.14');
            assert.strictEqual(
                net10Row.LatestOverallVersion,
                undefined,
                'an uninstallable overall version is never offered, even with the override on'
            );
        });
    });

    // ----------------------------------------------------------------
    // getPackage lane cap
    // ----------------------------------------------------------------
    suite('getPackage lane cap', () => {
        function stubSinglePackageFeed(packageObj: Package, incompatible: string[] = []): void {
            sandbox.stub(vscode.workspace, 'workspaceFolders').value([{ uri: { fsPath: '/ws' } }]);
            sandbox.stub(NuGetConfigResolver, 'GetSourcesAndDecodePasswordsAsync').resolves([
                { Name: 'nuget.org', Url: 'https://api.nuget.org/v3/index.json' },
            ]);
            const api = {
                GetPackageAsync: sandbox.stub().resolves({ data: packageObj, isError: false, errorMessage: undefined }),
                GetVersionCompatibilityAsync: sandbox.stub().callsFake(
                    async (_id: string, _frameworks: string[], versions: string[]) => ({
                        data: versions.map((version) => (incompatible.includes(version)
                            ? { Version: version, Compatible: false, Known: true }
                            : { Version: version, Compatible: true, Known: false })),
                    })
                ),
            };
            sandbox.stub(nugetApiFactory, 'GetSourceApiAsync').resolves(
                api as unknown as Awaited<ReturnType<typeof nugetApiFactory.GetSourceApiAsync>>
            );
        }

        function loggingPackage(versions: string[]): Package {
            const highest = [...versions].sort().reverse()[0]!;
            return {
                Id: 'Microsoft.Extensions.Logging',
                Name: 'Microsoft.Extensions.Logging',
                Authors: ['Microsoft'],
                Description: '',
                IconUrl: '',
                LicenseUrl: '',
                ProjectUrl: '',
                Registration: '',
                TotalDownloads: null,
                Verified: null,
                InstalledVersion: '',
                Version: highest,
                Versions: versions.map((version) => ({ Version: version })),
                Tags: [],
            };
        }

        function stubOverride(): void {
            const get = sandbox.stub().callsFake((key: string) =>
                key === 'allowMajorVersionOverride' ? true : undefined
            );
            sandbox.stub(vscode.workspace, 'getConfiguration').returns(
                { get } as unknown as vscode.WorkspaceConfiguration
            );
        }

        test('caps the recommended version to the row major when the store ships only cross-major', async () => {
            stubSinglePackageFeed(loggingPackage(['10.0.13', '11.0.0-rc.3']));

            const result = await createHostAPI().getPackageAsync({
                Url: '',
                Id: 'Microsoft.Extensions.Logging',
                Prerelease: true,
                Framework: 'net10.0',
                ScopeTargetFrameworks: ['net8.0', 'net10.0'],
                InstalledVersion: '10.0.13',
            });

            assert.ok(result.ok, result.ok ? '' : result.error);
            assert.strictEqual(result.value.Package.Version, '10.0.13', 'arrow hidden: nothing newer on the lane');
        });

        test('recommends the newest lane version that is newer than installed', async () => {
            stubSinglePackageFeed(loggingPackage(['10.0.13', '10.0.14', '11.0.0-rc.3']));

            const result = await createHostAPI().getPackageAsync({
                Url: '',
                Id: 'Microsoft.Extensions.Logging',
                Prerelease: true,
                Framework: 'net10.0',
                ScopeTargetFrameworks: ['net8.0', 'net10.0'],
                InstalledVersion: '10.0.13',
            });

            assert.ok(result.ok, result.ok ? '' : result.error);
            assert.strictEqual(result.value.Package.Version, '10.0.14');
        });

        test('recommends the overall latest when the major override is enabled', async () => {
            stubSinglePackageFeed(loggingPackage(['10.0.13', '11.0.0-rc.3']));
            stubOverride();

            const result = await createHostAPI().getPackageAsync({
                Url: '',
                Id: 'Microsoft.Extensions.Logging',
                Prerelease: true,
                Framework: 'net10.0',
                ScopeTargetFrameworks: ['net8.0', 'net10.0'],
                InstalledVersion: '10.0.13',
            });

            assert.ok(result.ok, result.ok ? '' : result.error);
            assert.strictEqual(result.value.Package.Version, '11.0.0-rc.3');
        });

        test('drops an uninstallable cross-major arrow to the highest compatible newer version', async () => {
            stubSinglePackageFeed(loggingPackage(['11.0.0', '11.0.5', '12.0.0']), ['12.0.0']);

            const result = await createHostAPI().getPackageAsync({
                Url: '',
                Id: 'Microsoft.Extensions.Logging',
                Prerelease: false,
                Framework: 'net10.0',
                InstalledVersion: '11.0.0',
            });

            assert.ok(result.ok, result.ok ? '' : result.error);
            assert.strictEqual(result.value.Package.Version, '11.0.5', '12.0.0 is uninstallable; 11.0.5 is the safe bump');
            assert.deepStrictEqual(
                result.value.Package.Versions.map((entry) => entry.Version),
                ['11.0.0', '11.0.5', '12.0.0'],
                'the version picker still lists every version'
            );
        });

        test('hides the arrow (falls back to the installed version) when nothing newer is compatible', async () => {
            stubSinglePackageFeed(loggingPackage(['11.0.0', '12.0.0']), ['12.0.0']);

            const result = await createHostAPI().getPackageAsync({
                Url: '',
                Id: 'Microsoft.Extensions.Logging',
                Prerelease: false,
                Framework: 'net10.0',
                InstalledVersion: '11.0.0',
            });

            assert.ok(result.ok, result.ok ? '' : result.error);
            assert.strictEqual(result.value.Package.Version, '11.0.0', 'no installable newer version, arrow hidden');
        });
    });


    // ----------------------------------------------------------------
    // CPM write scope
    // ----------------------------------------------------------------
    suite('CPM write scope', () => {
        let workspaceDir: string;
        let projectPath: string;

        function setupWorkspace(fixture: string): void {
            workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'host-cpm-write-'));
            const propsPath = path.join(workspaceDir, 'Directory.Packages.props');
            fs.writeFileSync(
                propsPath,
                fs.readFileSync(path.join(fixturesRoot(), 'cpm', fixture), 'utf8')
            );
            projectPath = path.join(workspaceDir, 'App.csproj');
            fs.writeFileSync(
                projectPath,
                '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net10.0</TargetFramework><ManagePackageVersionsCentrally>true</ManagePackageVersionsCentrally></PropertyGroup><ItemGroup><PackageReference Include="Pkg.Shared" /><PackageReference Include="Microsoft.Extensions.Logging" /></ItemGroup></Project>'
            );

            sandbox.stub(vscode.workspace, 'workspaceFolders').value([{ uri: { fsPath: workspaceDir } }]);
            const map = FIXTURE_MAPS[fixture];
            if (!map) {
                throw new Error(`No CPM map fixture for ${fixture}`);
            }
            stubCpmReader(sandbox, map, propsPath);
        }

        teardown(() => {
            if (workspaceDir) {
                fs.rmSync(workspaceDir, { recursive: true, force: true });
            }
        });

        test('unconditional scope leaves conditional framework lines untouched', async () => {
            setupWorkspace('unconditional-plus-conditional.props');

            const api = createHostAPI();
            const result = await api.batchUpdatePackagesAsync({
                Updates: [{
                    PackageId: 'Pkg.Shared',
                    Version: '1.5.0',
                    ProjectPaths: [projectPath],
                    Scope: 'unconditional',
                }],
            });

            assert.ok(result.ok);
            assert.strictEqual(result.value.Results[0]!.Success, true);

            assert.deepStrictEqual(coreCallsTo('updateCpmVersions'), [{
                propsFilePath: path.join(workspaceDir, 'Directory.Packages.props'),
                changes: [{ packageId: 'Pkg.Shared', version: '1.5.0', scope: 'unconditional' }],
                projectPaths: [projectPath],
                workspaceRoots: [workspaceDir],
            }]);
        });

        test('consolidates only the requested framework line', async () => {
            setupWorkspace('negated-positive.props');

            const configStub = { get: sandbox.stub() };
            configStub.get.withArgs('skipRestore').returns('true');
            sandbox.stub(vscode.workspace, 'getConfiguration').returns(
                configStub as unknown as vscode.WorkspaceConfiguration
            );

            const api = createHostAPI();
            const result = await api.consolidatePackagesAsync({
                PackageId: 'Microsoft.Extensions.Logging',
                TargetVersion: '10.0.14',
                ProjectPaths: [projectPath],
                CpmCondition: "!$(TargetFramework.StartsWith('net11.0'))",
                Scope: 'group',
            });

            assert.ok(result.ok, result.ok ? '' : result.error);

            assert.deepStrictEqual(coreCallsTo('updateCpmVersions'), [{
                propsFilePath: path.join(workspaceDir, 'Directory.Packages.props'),
                changes: [{
                    packageId: 'Microsoft.Extensions.Logging',
                    version: '10.0.14',
                    condition: "!$(TargetFramework.StartsWith('net11.0'))",
                    scope: 'group',
                }],
                projectPaths: [projectPath],
                workspaceRoots: [workspaceDir],
            }]);
        });

        test('refuses a blanket consolidation of a framework-scoped package', async () => {
            setupWorkspace('negated-positive.props');

            const configStub = { get: sandbox.stub() };
            configStub.get.withArgs('skipRestore').returns('true');
            sandbox.stub(vscode.workspace, 'getConfiguration').returns(
                configStub as unknown as vscode.WorkspaceConfiguration
            );

            const api = createHostAPI();
            const result = await api.consolidatePackagesAsync({
                PackageId: 'Microsoft.Extensions.Logging',
                TargetVersion: '10.0.14',
                ProjectPaths: [projectPath],
                Scope: 'all',
            });

            assert.strictEqual(result.ok, false);
            if (!result.ok) {
                assert.match(result.error, /framework-scoped versions/);
            }

            assert.deepStrictEqual(coreCallsTo('updateCpmVersions'), [], 'nothing may be written');
        });

        test('refuses an ambiguous multi-framework update without a condition', async () => {
            setupWorkspace('shared-id-positive-groups.props');

            const api = createHostAPI();
            const result = await api.batchUpdatePackagesAsync({
                Updates: [{
                    PackageId: 'Microsoft.Extensions.Http',
                    Version: '9.0.2',
                    ProjectPaths: [projectPath],
                }],
            });

            assert.ok(result.ok);
            assert.strictEqual(result.value.Results[0]!.Success, false);
            assert.match(result.value.Results[0]!.Error ?? '', /multiple framework-scoped versions/);
            assert.deepStrictEqual(coreCallsTo('updateCpmVersions'), [], 'nothing may be written');
        });

        test('updates restore but never build', async () => {
            setupWorkspace('unconditional-plus-conditional.props');

            const commands: string[][] = [];
            sandbox.stub(TaskExecutorDefault, 'ExecuteCommandAsync').callsFake(
                async (command: string, args: string[]) => {
                    commands.push([command, ...args]);
                }
            );

            const api = createHostAPI();
            const result = await api.batchUpdatePackagesAsync({
                Updates: [{
                    PackageId: 'Pkg.Shared',
                    Version: '1.5.0',
                    ProjectPaths: [projectPath],
                    Scope: 'unconditional',
                }],
                Transactional: true,
                SkipRestore: false,
            });

            assert.ok(result.ok, result.ok ? '' : result.error);
            assert.strictEqual(coreCallsTo('updateCpmVersions').length, 1);
            assert.ok(commands.length > 0, 'the update must at least restore');
            assert.ok(
                commands.some(([, subcommand]) => subcommand === 'restore'),
                'the update must restore the affected project'
            );
            for (const [command, ...args] of commands) {
                assert.strictEqual(command, 'dotnet');
                assert.notStrictEqual(args[0], 'build', 'building is left to the user');
                assert.ok(
                    ['restore', 'add', 'remove'].includes(args[0] ?? ''),
                    `unexpected dotnet command: ${args.join(' ')}`
                );
            }
        });

        test('a batch failure rolls back a property file returned by resolveCpmWriteTargets', async () => {
            setupWorkspace('unconditional-plus-conditional.props');
            const propertyPath = path.join(workspaceDir, 'Directory.Build.props');
            const propertyContent =
                '<Project>\n  <PropertyGroup>\n    <PkgSharedVersion>1.0.0</PkgSharedVersion>\n  </PropertyGroup>\n</Project>\n';
            fs.writeFileSync(propertyPath, propertyContent);

            // The writer would edit the property file, not the props file; the snapshot set must
            // therefore include it so a failed restore can roll it back.
            stubCoreCall('resolveCpmWriteTargets', () => ({ files: [propertyPath] }));
            stubCoreCall('updateCpmVersions', async () => {
                fs.writeFileSync(propertyPath, propertyContent.replace('1.0.0', '1.5.0'));
                return { applied: 1 };
            });
            sandbox.stub(TaskExecutorDefault, 'ExecuteCommandAsync').rejects(
                new DotnetError('dotnet exited with code 1', '')
            );

            const api = createHostAPI();
            const result = await api.batchUpdatePackagesAsync({
                Updates: [{
                    PackageId: 'Pkg.Shared',
                    Version: '1.5.0',
                    ProjectPaths: [projectPath],
                    Scope: 'unconditional',
                }],
                Transactional: true,
                SkipRestore: false,
            });

            assert.ok(result.ok, result.ok ? '' : result.error);
            assert.strictEqual(result.value.RolledBack, true);
            assert.strictEqual(
                fs.readFileSync(propertyPath, 'utf8'),
                propertyContent,
                'the property file returned by resolveCpmWriteTargets must be restored'
            );
        });

        test('rejects update and restore paths outside the workspace', async () => {
            setupWorkspace('single-group.props');
            const outside = path.join(workspaceDir, '..', 'Evil.csproj');

            const api = createHostAPI();
            const update = await api.updateProjectAsync({
                ProjectPath: outside,
                PackageId: 'Newtonsoft.Json',
                Version: '13.0.3',
                Type: 'UPDATE',
            });
            assert.strictEqual(update.ok, false);

            const restore = await api.restoreProjectsAsync({ ProjectPaths: [outside] });
            assert.strictEqual(restore.ok, false);

            const batch = await api.batchUpdatePackagesAsync({
                Updates: [{
                    PackageId: 'Newtonsoft.Json',
                    Version: '13.0.3',
                    ProjectPaths: [outside],
                }],
            });
            assert.strictEqual(batch.ok, false);
        });

        test('rejects invalid package IDs and versions before writing', async () => {
            setupWorkspace('single-group.props');
            const api = createHostAPI();

            const badId = await api.updateProjectAsync({
                ProjectPath: projectPath,
                PackageId: 'Evil" /><PackageVersion Include="X',
                Version: '1.0.0',
                Type: 'UPDATE',
            });
            assert.strictEqual(badId.ok, false);

            const badVersion = await api.updateProjectAsync({
                ProjectPath: projectPath,
                PackageId: 'Pkg.Shared',
                Version: '1.0.0" /><Import Project="evil.props"',
                Type: 'UPDATE',
            });
            assert.strictEqual(badVersion.ok, false);
        });

        test('matches vulnerabilities case-insensitively and returns the original package ID', async () => {
            setupWorkspace('negated-positive.props');

            sandbox.stub(vscode.workspace, 'findFiles').callsFake(async (pattern: vscode.GlobPattern) =>
                String(pattern).includes('sln') ? [] : [{ fsPath: projectPath }] as vscode.Uri[]
            );
            stubProjectParsing(() => ({
                Path: projectPath,
                Name: 'App.csproj',
                CpmEnabled: true,
                TargetFrameworks: ['net10.0'],
                TfmSource: 'msbuild',
                Packages: [{
                    Id: 'Microsoft.Extensions.Logging',
                    Version: '10.0.13',
                    IsPinned: false,
                    VersionSource: 'central',
                    CpmFramework: 'not net11.0',
                    CpmResolutions: [{
                        Tfm: 'net10.0',
                        Version: '10.0.13',
                        Condition: "!$(TargetFramework.StartsWith('net11.0'))",
                        ConditionLabel: 'not net11.0',
                        Matched: true,
                    }],
                }],
            } as Project));
            sandbox.stub(NuGetConfigResolver, 'GetSourcesAndDecodePasswordsAsync').resolves([
                { Name: 'nuget.org', Url: 'https://api.nuget.org/v3/index.json' },
            ]);
            sandbox.stub(nugetApiFactory, 'GetSourceApiAsync').resolves({
                GetVulnerabilitiesAsync: async () => new Map([
                    ['MICROSOFT.EXTENSIONS.LOGGING', [{
                        url: 'https://advisory.example/1',
                        severity: 3,
                        versions: '[0.0.0, )',
                    }]],
                ]),
            } as unknown as Awaited<ReturnType<typeof nugetApiFactory.GetSourceApiAsync>>);

            const api = createHostAPI();
            const result = await api.getVulnerablePackagesAsync({ ForceReload: false });

            assert.ok(result.ok);
            const row = result.value.Packages.find((pkg) => pkg.Id === 'Microsoft.Extensions.Logging');
            assert.ok(row, 'the original package ID must be preserved');
            assert.strictEqual(row!.InstalledVersion, '10.0.13');
            assert.deepStrictEqual(row!.CpmFrameworks, ['net10.0']);
        });
    });

    // ----------------------------------------------------------------
    // Restore diagnostics and transactional single update
    // ----------------------------------------------------------------
    suite('restore diagnostics', () => {
        const NU1107_OUTPUT = [
            'C:\\ws\\Sample.Api.csproj : error NU1107: Version conflict detected for Microsoft.EntityFrameworkCore.Relational. Install/reference Microsoft.EntityFrameworkCore.Relational 11.0.0-rc.3.26522.148 directly to project Sample.Api to resolve this issue.',
            'C:\\ws\\Sample.Api.csproj :  Sample.Api -> I-Synergy.Framework.EventSourcing.EntityFramework -> Microsoft.EntityFrameworkCore.Relational (>= 11.0.0-rc.3.26522.148)',
            'C:\\ws\\Sample.Api.csproj :  Sample.Api -> Npgsql.EntityFrameworkCore.PostgreSQL 11.0.0-rc.2 -> Microsoft.EntityFrameworkCore.Relational (= 11.0.0-rc.2.26504.105).',
        ].join('\n');

        let workspaceDir: string;

        setup(() => {
            workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'host-restore-'));
            sandbox.stub(vscode.workspace, 'workspaceFolders').value([{ uri: { fsPath: workspaceDir } }]);
            sandbox.stub(vscode.workspace, 'getConfiguration').returns({
                get: () => undefined,
            } as unknown as vscode.WorkspaceConfiguration);
        });

        teardown(() => {
            fs.rmSync(workspaceDir, { recursive: true, force: true });
        });

        test('reports the NU1107 constraint chain instead of a generic message', async () => {
            const projectPath = path.join(workspaceDir, 'App.csproj');
            fs.writeFileSync(projectPath, '<Project Sdk="Microsoft.NET.Sdk"></Project>');
            sandbox.stub(TaskExecutorDefault, 'ExecuteCommandAsync').rejects(
                new DotnetError('dotnet exited with code 1', NU1107_OUTPUT)
            );

            const api = createHostAPI();
            const result = await api.restoreProjectsAsync({ ProjectPaths: [projectPath] });

            assert.strictEqual(result.ok, false);
            if (!result.ok) {
                assert.match(result.error, /NU1107/);
                assert.match(result.error, /Microsoft\.EntityFrameworkCore\.Relational/);
                assert.match(result.error, /Npgsql\.EntityFrameworkCore\.PostgreSQL 11\.0\.0-rc\.2/);
                assert.match(result.error, /= 11\.0\.0-rc\.2\.26504\.105/);
                assert.match(result.error, />= 11\.0\.0-rc\.3\.26522\.148/);
            }
        });

        test('rolls back the project and props files when a single update cannot restore', async () => {
            const projectPath = path.join(workspaceDir, 'App.csproj');
            const propsPath = path.join(workspaceDir, 'Directory.Packages.props');
            const projectContent = '<Project Sdk="Microsoft.NET.Sdk"></Project>';
            const propsContent = [
                '<Project>',
                '  <ItemGroup>',
                '    <PackageVersion Include="Microsoft.EntityFrameworkCore.Relational" Version="11.0.0-rc.2.26504.105" />',
                '  </ItemGroup>',
                '</Project>',
            ].join('\n');
            fs.writeFileSync(projectPath, projectContent);
            fs.writeFileSync(propsPath, propsContent);

            sandbox.stub(CpmReader, 'FindCpmFilePathAsync').resolves(propsPath);
            sandbox.stub(CpmReader, 'GetFrameworkPackageMapAsync').resolves(cpmMap({
                unconditional: { 'Microsoft.EntityFrameworkCore.Relational': '11.0.0-rc.2.26504.105' },
            }));
            stubCoreCall('updatePackageVersion', () => {
                fs.writeFileSync(
                    propsPath,
                    propsContent.replace('11.0.0-rc.2.26504.105', '11.0.0-rc.3.26522.148')
                );
                return { updated: true };
            });
            sandbox.stub(TaskExecutorDefault, 'ExecuteCommandAsync').callsFake(async (_command, _args, operationId) => {
                if (String(operationId).startsWith('rollback-restore-')) return;
                throw new DotnetError('dotnet exited with code 1', NU1107_OUTPUT);
            });

            const api = createHostAPI();
            const result = await api.updateProjectAsync({
                ProjectPath: projectPath,
                PackageId: 'Microsoft.EntityFrameworkCore.Relational',
                Version: '11.0.0-rc.3.26522.148',
                Type: 'UPDATE',
            });

            assert.strictEqual(result.ok, false);
            if (!result.ok) {
                assert.match(result.error, /rolled back/);
                assert.match(result.error, /NU1107/);
            }
            assert.strictEqual(fs.readFileSync(propsPath, 'utf8'), propsContent);
            assert.strictEqual(fs.readFileSync(projectPath, 'utf8'), projectContent);
            assert.deepStrictEqual(coreCallsTo('updatePackageVersion'), [{
                projectPath,
                packageId: 'Microsoft.EntityFrameworkCore.Relational',
                version: '11.0.0-rc.3.26522.148',
                scope: 'unconditional',
                workspaceRoots: [workspaceDir],
            }]);
        });

        test('treats an already-absent PackageReference as a successful uninstall', async () => {
            // The dependency analysis reads project.assets.json, which can still list a
            // reference that is no longer in the .csproj. `dotnet remove package` reports
            // "does not contain any PackageReference"; the uninstall goal is already met.
            const projectPath = path.join(workspaceDir, 'App.csproj');
            fs.writeFileSync(projectPath, '<Project Sdk="Microsoft.NET.Sdk"></Project>');
            stubProjectParsing(() => ({
                Name: 'App',
                Path: projectPath,
                CpmEnabled: false,
                Packages: [],
            } as unknown as Project));
            sandbox.stub(CpmReader, 'FindCpmFilePathAsync').resolves(null);
            sandbox.stub(TaskExecutorDefault, 'ExecuteCommandAsync').callsFake(
                async (_command: string, args: string[]) => {
                    if (args[0] === 'remove') {
                        throw new DotnetError(
                            'dotnet exited with code 1',
                            "error: Project 'App.csproj' does not contain any PackageReference 'Sentry' to Remove."
                        );
                    }
                }
            );

            const api = createHostAPI();
            const result = await api.updateProjectAsync({
                ProjectPath: projectPath,
                PackageId: 'Sentry',
                Version: '5.0.0',
                Type: 'UNINSTALL',
            });

            assert.ok(result.ok, result.ok ? '' : result.error);
        });

        test('updateCentralVersions restores a property file when its restore fails', async () => {
            const projectPath = path.join(workspaceDir, 'App.csproj');
            const propsPath = path.join(workspaceDir, 'Directory.Packages.props');
            const propertyPath = path.join(workspaceDir, 'Directory.Build.props');
            const propsContent = [
                '<Project>',
                '  <ItemGroup>',
                '    <PackageVersion Include="Pkg.Shared" Version="$(PkgSharedVersion)" />',
                '  </ItemGroup>',
                '</Project>',
            ].join('\n');
            const propertyContent =
                '<Project>\n  <PropertyGroup>\n    <PkgSharedVersion>1.0.0</PkgSharedVersion>\n  </PropertyGroup>\n</Project>\n';
            fs.writeFileSync(projectPath, '<Project Sdk="Microsoft.NET.Sdk"></Project>');
            fs.writeFileSync(propsPath, propsContent);
            fs.writeFileSync(propertyPath, propertyContent);

            sandbox.stub(CpmReader, 'GetFrameworkPackageMapAsync').resolves(
                cpmMap({ unconditional: { 'Pkg.Shared': '1.0.0' } })
            );
            // The write resolves to the property file, not the props file.
            stubCoreCall('resolveCpmWriteTargets', () => ({ files: [propertyPath] }));
            stubCoreCall('updateCpmVersions', async () => {
                fs.writeFileSync(propertyPath, propertyContent.replace('1.0.0', '1.5.0'));
                return { applied: 1 };
            });
            sandbox.stub(TaskExecutorDefault, 'ExecuteCommandAsync').rejects(
                new DotnetError('dotnet exited with code 1', '')
            );

            const api = createHostAPI();
            const result = await api.updateCentralVersionsAsync({
                ProjectPaths: [projectPath],
                Updates: [{ PackageId: 'Pkg.Shared', Version: '1.5.0' }],
            });

            assert.ok(result.ok, result.ok ? '' : result.error);
            assert.ok(result.ok && result.value.RestoreError, 'the restore failure is reported');
            assert.strictEqual(
                fs.readFileSync(propertyPath, 'utf8'),
                propertyContent,
                'the property file the central write edited must be restored'
            );
        });
    });

    // ----------------------------------------------------------------
    // Mutation jobs
    // ----------------------------------------------------------------
    suite('mutation jobs', () => {
        let workspaceDir: string;
        let projectPath: string;

        function setupWorkspace(fixture: string, mapOverride?: CpmPackageMap): void {
            workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'host-batch-job-'));
            const propsPath = path.join(workspaceDir, 'Directory.Packages.props');
            fs.writeFileSync(
                propsPath,
                fs.readFileSync(path.join(fixturesRoot(), 'cpm', fixture), 'utf8')
            );
            projectPath = path.join(workspaceDir, 'App.csproj');
            fs.writeFileSync(
                projectPath,
                '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net10.0</TargetFramework><ManagePackageVersionsCentrally>true</ManagePackageVersionsCentrally></PropertyGroup><ItemGroup><PackageReference Include="Pkg.Shared" /></ItemGroup></Project>'
            );
            sandbox.stub(vscode.workspace, 'workspaceFolders').value([{ uri: { fsPath: workspaceDir } }]);
            const map = mapOverride ?? FIXTURE_MAPS[fixture];
            if (!map) {
                throw new Error(`No CPM map fixture for ${fixture}`);
            }
            stubCpmReader(sandbox, map, propsPath);
        }

        function gate(): { wait: Promise<void>; open: () => void } {
            let open!: () => void;
            const wait = new Promise<void>((resolve) => { open = resolve; });
            return { wait, open };
        }

        function batchJob(status: Result<GetJobResponse>) {
            assert.ok(status.ok, status.ok ? '' : status.error);
            if (status.value.Kind !== 'batchUpdate') {
                throw new Error(`Unexpected job kind: ${status.value.Kind}`);
            }
            return status.value;
        }

        function skipRestoreConfig(): void {
            const configStub = { get: sandbox.stub() };
            configStub.get.withArgs('skipRestore').returns('true');
            sandbox.stub(vscode.workspace, 'getConfiguration').returns(
                configStub as unknown as vscode.WorkspaceConfiguration
            );
        }

        teardown(() => {
            OperationJobs.Reset();
            if (workspaceDir) {
                fs.rmSync(workspaceDir, { recursive: true, force: true });
            }
        });

        test('runs a batch update as a job and serves the final response', async () => {
            setupWorkspace('unconditional-plus-conditional.props');
            skipRestoreConfig();

            const api = createHostAPI();
            const started = await api.startBatchUpdateAsync({
                Updates: [{
                    PackageId: 'Pkg.Shared',
                    Version: '1.5.0',
                    ProjectPaths: [projectPath],
                    Scope: 'unconditional',
                }],
                Transactional: true,
                SkipRestore: true,
            });

            assert.ok(started.ok, started.ok ? '' : started.error);
            const status = await waitForJobAsync(api, started.value.JobId);

            assert.strictEqual(batchJob(status).State, 'completed');
            assert.strictEqual(batchJob(status).Percent, 100);
            assert.strictEqual(batchJob(status).Response?.Results[0]?.Success, true);
            assert.strictEqual(batchJob(status).Response?.RolledBack, undefined);

            assert.deepStrictEqual(coreCallsTo('updateCpmVersions'), [{
                propsFilePath: path.join(workspaceDir, 'Directory.Packages.props'),
                changes: [{ packageId: 'Pkg.Shared', version: '1.5.0', scope: 'unconditional' }],
                projectPaths: [projectPath],
                workspaceRoots: [workspaceDir],
            }]);
        });

        test('rolls back inside the job when the restore fails', async () => {
            setupWorkspace('unconditional-plus-conditional.props');
            const propsPath = path.join(workspaceDir, 'Directory.Packages.props');
            const propsBefore = fs.readFileSync(propsPath, 'utf8');
            sandbox.stub(TaskExecutorDefault, 'ExecuteCommandAsync').rejects(
                new DotnetError('dotnet exited with code 1', '')
            );
            // The core writes before the restore fails, so the rollback has something to undo.
            stubCoreCall('updateCpmVersions', () => {
                fs.writeFileSync(
                    propsPath,
                    fs.readFileSync(propsPath, 'utf8').replace('Version="1.0.0"', 'Version="1.5.0"')
                );
                return { applied: 1 };
            });

            const api = createHostAPI();
            const started = await api.startBatchUpdateAsync({
                Updates: [{
                    PackageId: 'Pkg.Shared',
                    Version: '1.5.0',
                    ProjectPaths: [projectPath],
                    Scope: 'unconditional',
                }],
                Transactional: true,
                SkipRestore: false,
            });

            assert.ok(started.ok, started.ok ? '' : started.error);
            const status = await waitForJobAsync(api, started.value.JobId);

            assert.strictEqual(batchJob(status).State, 'completed');
            assert.strictEqual(batchJob(status).Response?.RolledBack, true);
            assert.ok(batchJob(status).Response?.RestoreError);
            assert.strictEqual(coreCallsTo('updateCpmVersions').length, 1);
            assert.strictEqual(fs.readFileSync(propsPath, 'utf8'), propsBefore);
        });

        test('refuses to start a second job while one is running', async () => {
            setupWorkspace('unconditional-plus-conditional.props');
            skipRestoreConfig();

            const blocker = gate();
            stubCoreCall('updateCpmVersions', async () => {
                await blocker.wait;
                return { applied: 1 };
            });

            const api = createHostAPI();
            const request = {
                Updates: [{
                    PackageId: 'Pkg.Shared',
                    Version: '1.5.0',
                    ProjectPaths: [projectPath],
                    Scope: 'unconditional' as const,
                }],
                Transactional: true,
                SkipRestore: true,
            };

            const first = await api.startBatchUpdateAsync(request);
            assert.ok(first.ok, first.ok ? '' : first.error);

            const second = await api.startBatchUpdateAsync(request);
            assert.strictEqual(second.ok, false);
            if (!second.ok) {
                assert.match(second.error, /already running/);
            }

            blocker.open();
            await waitForJobAsync(api, first.value.JobId);
        });

        test('cancel aborts the job and rolls back the writes it already applied', async () => {
            setupWorkspace('unconditional-plus-conditional.props');
            const propsPath = path.join(workspaceDir, 'Directory.Packages.props');
            const propsBefore = fs.readFileSync(propsPath, 'utf8');

            let written = false;
            let writeStarted!: () => void;
            const reachedWrite = new Promise<void>((resolve) => { writeStarted = resolve; });
            const blocker = gate();
            stubCoreCall('updateCpmVersions', async (params) => {
                const propsFilePath = (params as unknown as { propsFilePath: string }).propsFilePath;
                writeStarted();
                await blocker.wait;
                fs.writeFileSync(
                    propsFilePath,
                    fs.readFileSync(propsFilePath, 'utf8').replace('Version="1.0.0"', 'Version="1.5.0"')
                );
                written = true;
                return { applied: 1 };
            });

            const api = createHostAPI();
            const started = await api.startBatchUpdateAsync({
                Updates: [{
                    PackageId: 'Pkg.Shared',
                    Version: '1.5.0',
                    ProjectPaths: [projectPath],
                    Scope: 'unconditional',
                }],
                Transactional: true,
                SkipRestore: true,
            });
            assert.ok(started.ok, started.ok ? '' : started.error);

            // Cancel only once the transaction is mid-write, so the abort has
            // something to roll back.
            await reachedWrite;
            const cancelled = await api.cancelJobAsync({ JobId: started.value.JobId });
            assert.ok(cancelled.ok, cancelled.ok ? '' : cancelled.error);

            // The runner is parked inside the CPM write, so let it finish the
            // iteration; the aborted signal then triggers the rollback.
            blocker.open();
            const status = await waitForJobAsync(api, started.value.JobId);

            assert.strictEqual(batchJob(status).State, 'cancelled');
            assert.strictEqual(batchJob(status).Response?.RolledBack, true);
            assert.strictEqual(batchJob(status).Response?.Cancelled, true);
            assert.strictEqual(written, true, 'the cancelled job must have written before rolling back');
            assert.strictEqual(fs.readFileSync(propsPath, 'utf8'), propsBefore);
            assert.strictEqual(coreCallsTo('updateCpmVersions').length, 1);
        });

        test('runs a package update as a job', async () => {
            setupWorkspace('unconditional-plus-conditional.props');
            sandbox.stub(TaskExecutorDefault, 'ExecuteCommandAsync').resolves();
            stubProjectParsing(() => ({
                Path: projectPath,
                Name: 'App.csproj',
                CpmEnabled: true,
                Packages: [],
            } as Project));

            const api = createHostAPI();
            const started = await api.startProjectUpdateAsync({
                ProjectPath: projectPath,
                PackageId: 'Pkg.Shared',
                Version: '1.5.0',
                Type: 'UPDATE',
                CpmCondition: "$(TargetFramework.StartsWith('net10.0'))",
            });

            assert.ok(started.ok, started.ok ? '' : started.error);
            const status = await waitForJobAsync(api, started.value.JobId);
            assert.ok(status.ok);
            assert.strictEqual(status.value.Kind, 'projectUpdate');
            assert.strictEqual(status.value.State, 'completed');

            assert.deepStrictEqual(coreCallsTo('updatePackageVersion'), [{
                projectPath,
                packageId: 'Pkg.Shared',
                version: '1.5.0',
                condition: "$(TargetFramework.StartsWith('net10.0'))",
                scope: 'group',
                workspaceRoots: [workspaceDir],
            }]);
        });

        test('runs a consolidation as a job', async () => {
            setupWorkspace('unconditional-plus-conditional.props');
            skipRestoreConfig();

            const api = createHostAPI();
            const started = await api.startConsolidateAsync({
                PackageId: 'Pkg.Shared',
                TargetVersion: '3.0.0',
                ProjectPaths: [projectPath],
                Scope: 'unconditional',
            });

            assert.ok(started.ok, started.ok ? '' : started.error);
            const status = await waitForJobAsync(api, started.value.JobId);
            assert.ok(status.ok);
            assert.strictEqual(status.value.Kind, 'consolidate');
            assert.strictEqual(status.value.State, 'completed');

            assert.deepStrictEqual(coreCallsTo('updateCpmVersions'), [{
                propsFilePath: path.join(workspaceDir, 'Directory.Packages.props'),
                changes: [{ packageId: 'Pkg.Shared', version: '3.0.0', scope: 'unconditional' }],
                projectPaths: [projectPath],
                workspaceRoots: [workspaceDir],
            }]);
        });

        test('runs a cleanup as a job', async () => {
            setupWorkspace('unconditional-plus-conditional.props');
            sandbox.stub(vscode.workspace, 'findFiles').resolves([]);

            const api = createHostAPI();
            const started = await api.startCleanupAsync({});

            assert.ok(started.ok, started.ok ? '' : started.error);
            const status = await waitForJobAsync(api, started.value.JobId);
            assert.ok(status.ok);
            assert.strictEqual(status.value.Kind, 'cleanup');
            assert.strictEqual(status.value.State, 'completed');
            if (status.value.Kind === 'cleanup') {
                assert.deepStrictEqual(status.value.Response?.Removed, []);
            }
        });

        function writeAssets(libraries: Record<string, string>, edges: Record<string, Record<string, string>> = {}): void {
            const assetsLibraries: Record<string, { type: string }> = {};
            for (const [id, version] of Object.entries(libraries)) {
                assetsLibraries[`${id}/${version}`] = { type: 'package' };
            }
            const target: Record<string, { dependencies?: Record<string, string> }> = {};
            for (const [id, version] of Object.entries(libraries)) {
                target[`${id}/${version}`] = edges[id] ? { dependencies: edges[id] } : {};
            }
            fs.mkdirSync(path.join(workspaceDir, 'obj'), { recursive: true });
            fs.writeFileSync(
                path.join(workspaceDir, 'obj', 'project.assets.json'),
                JSON.stringify({ libraries: assetsLibraries, targets: { 'net10.0': target } })
            );
        }

        function stubPackageMetadataByVersion(
            packages: Record<string, Record<string, Array<{ package: string; versionRange: string }>>>
        ): void {
            // The assets graph keys packages by their lowercased id.
            const byLowerId = new Map(
                Object.entries(packages).map(([id, versions]) => [id.toLowerCase(), versions] as const)
            );
            const api = {
                GetPackageAsync: async (packageId: string) => ({
                    data: {
                        Versions: Object.keys(byLowerId.get(packageId.toLowerCase()) ?? {}).map((version) => ({
                            Version: version,
                        })),
                    },
                }),
                // Metadata is addressed by id + version, not by a registration leaf URL.
                GetPackageDetailsAsync: async (packageId: string, version: string) => {
                    return {
                        data: {
                            dependencies: {
                                frameworks: {
                                    'net10.0': byLowerId.get(packageId.toLowerCase())?.[version] ?? [],
                                },
                            },
                        },
                    };
                },
            };
            sandbox.stub(nugetApiFactory, 'GetSourceApiAsync').resolves(
                api as unknown as Awaited<ReturnType<typeof nugetApiFactory.GetSourceApiAsync>>
            );
            sandbox.stub(NuGetConfigResolver, 'GetSourcesAndDecodePasswordsAsync').resolves([
                { Name: 'nuget.org', Url: 'https://api.nuget.org/v3/index.json' },
            ]);
        }

        function stubPackageMetadata(
            version: string,
            dependencies: Array<{ package: string; versionRange: string }>
        ): void {
            const api = {
                GetPackageAsync: async (packageId: string) => ({
                    data: { Versions: [{ Id: `reg-${packageId}`, Version: version }] },
                }),
                GetPackageDetailsAsync: async () => ({
                    data: { dependencies: { frameworks: { 'net10.0': dependencies } } },
                }),
            };
            sandbox.stub(nugetApiFactory, 'GetSourceApiAsync').resolves(
                api as unknown as Awaited<ReturnType<typeof nugetApiFactory.GetSourceApiAsync>>
            );
            sandbox.stub(NuGetConfigResolver, 'GetSourcesAndDecodePasswordsAsync').resolves([
                { Name: 'nuget.org', Url: 'https://api.nuget.org/v3/index.json' },
            ]);
        }

        test('preflight reports a selected version that violates the graph', async () => {
            setupWorkspace('unconditional-plus-conditional.props');
            // The installed graph resolves Pkg.Leaf 2.0.0, but the new
            // Pkg.Shared 1.5.0 requires it at exactly 1.0.0. The core computes the
            // closure; here its answer is canned and the host only maps it.
            writeAssets({ 'Pkg.Shared': '1.0.0', 'Pkg.Leaf': '2.0.0' });
            stubPackageMetadata('1.5.0', [{ package: 'Pkg.Leaf', versionRange: '[1.0.0]' }]);
            stubCoreCall('computeRequirementClosure', () => ({
                Conflicts: [{
                    PackageId: 'Pkg.Leaf',
                    RequiredBy: 'Pkg.Shared',
                    RequiredByVersion: '1.5.0',
                    Range: '[1.0.0]',
                    RequiredVersion: '1.0.0',
                    Tfm: 'net10.0',
                }],
                Planned: { 'pkg.leaf': '1.0.0' },
            }));

            const api = createHostAPI();
            const result = await api.checkBatchUpdateAsync({
                Updates: [{
                    PackageId: 'Pkg.Shared',
                    Version: '1.5.0',
                    ProjectPaths: [projectPath],
                    Scope: 'unconditional',
                }],
                Transactional: true,
            });

            assert.ok(result.ok, result.ok ? '' : result.error);
            assert.strictEqual(result.value.Conflicts.length, 1);
            const conflict = result.value.Conflicts[0]!;
            assert.strictEqual(conflict.PackageId, 'Pkg.Shared');
            assert.strictEqual(conflict.BlockedByPackageId, 'Pkg.Leaf');
            assert.strictEqual(conflict.RequiredRange, '[1.0.0]');
            assert.strictEqual(conflict.EffectiveVersion, '2.0.0');
            assert.match(conflict.Reason, /requires Pkg\.Leaf \[1\.0\.0\]/);

            assert.deepStrictEqual(coreCallsTo('computeRequirementClosure'), [{
                selected: [{ id: 'Pkg.Shared', version: '1.5.0' }],
                tfms: ['net10.0'],
                effective: { 'pkg.shared': '1.5.0', 'pkg.leaf': '2.0.0' },
                constrained: { 'net10.0': ['pkg.shared'] },
                constrainAll: true,
                maxInspected: 250,
                sources: [{ url: 'https://api.nuget.org/v3/index.json' }],
            }]);
        });

        test('preflight accepts a compatible selection', async () => {
            setupWorkspace('unconditional-plus-conditional.props');
            writeAssets({ 'Pkg.Shared': '1.0.0', 'Pkg.Leaf': '2.0.0' });
            stubPackageMetadata('1.5.0', [{ package: 'Pkg.Leaf', versionRange: '[2.0.0, )' }]);

            const api = createHostAPI();
            const result = await api.checkBatchUpdateAsync({
                Updates: [{
                    PackageId: 'Pkg.Shared',
                    Version: '1.5.0',
                    ProjectPaths: [projectPath],
                    Scope: 'unconditional',
                }],
                Transactional: true,
            });

            assert.ok(result.ok, result.ok ? '' : result.error);
            assert.deepStrictEqual(result.value.Conflicts, []);
            assert.strictEqual(coreCallsTo('computeRequirementClosure').length, 1);
        });

        test('preflight reports installed ranges that the selection would break', async () => {
            setupWorkspace('unconditional-plus-conditional.props');
            // Pkg.Pinner pins Pkg.Shared to exactly 1.0.0 and is not updated.
            writeAssets(
                { 'Pkg.Shared': '1.0.0', 'Pkg.Pinner': '1.0.0' },
                { 'Pkg.Pinner': { 'Pkg.Shared': '[1.0.0]' } }
            );
            stubPackageMetadataByVersion({
                'Pkg.Shared': { '1.5.0': [] },
                'Pkg.Pinner': { '1.0.0': [{ package: 'Pkg.Shared', versionRange: '[1.0.0]' }] },
            });

            const api = createHostAPI();
            const result = await api.checkBatchUpdateAsync({
                Updates: [{
                    PackageId: 'Pkg.Shared',
                    Version: '1.5.0',
                    ProjectPaths: [projectPath],
                    Scope: 'unconditional',
                }],
                Transactional: true,
            });

            assert.ok(result.ok, result.ok ? '' : result.error);
            assert.strictEqual(result.value.Conflicts.length, 1);
            // A transitive package has no project-file casing to borrow.
            assert.strictEqual(result.value.Conflicts[0]!.BlockedByPackageId.toLowerCase(), 'pkg.pinner');
            assert.strictEqual(result.value.Conflicts[0]!.RequiredRange, '[1.0.0]');
        });

        test('a transactional batch defers non-CPM restores to the single final restore', async () => {
            setupWorkspace('unconditional-plus-conditional.props');
            const commands: string[][] = [];
            sandbox.stub(TaskExecutorDefault, 'ExecuteCommandAsync').callsFake(
                async (command: string, args: string[]) => {
                    commands.push([command, ...args]);
                }
            );

            const api = createHostAPI();
            const result = await api.batchUpdatePackagesAsync({
                Updates: [{
                    PackageId: 'Pkg.AddedOnly',
                    Version: '1.5.0',
                    ProjectPaths: [projectPath],
                }],
                Transactional: true,
                SkipRestore: false,
            });

            assert.ok(result.ok, result.ok ? '' : result.error);
            const adds = commands.filter(([, subcommand]) => subcommand === 'add');
            const restores = commands.filter(([, subcommand]) => subcommand === 'restore');
            assert.strictEqual(adds.length, 1, 'the non-CPM row goes through dotnet add');
            assert.ok(adds[0]!.includes('--no-restore'), 'the add must not restore on its own');
            assert.strictEqual(restores.length, 1, 'one restore covers the whole batch');
        });

        test('names the batch rows a failed restore points at', async () => {
            setupWorkspace('unconditional-plus-conditional.props', cpmMap({
                unconditional: {
                    'Microsoft.EntityFrameworkCore.Relational': '11.0.0-rc.2.26504.105',
                },
            }));
            fs.writeFileSync(
                path.join(workspaceDir, 'Directory.Packages.props'),
                [
                    '<Project>',
                    '  <PropertyGroup>',
                    '    <ManagePackageVersionsCentrally>true</ManagePackageVersionsCentrally>',
                    '  </PropertyGroup>',
                    '  <ItemGroup>',
                    '    <PackageVersion Include="Microsoft.EntityFrameworkCore.Relational" Version="11.0.0-rc.2.26504.105" />',
                    '  </ItemGroup>',
                    '</Project>',
                ].join('\n')
            );

            const output = [
                '/ws/Sample.Api.csproj : error NU1107: Version conflict detected for Microsoft.EntityFrameworkCore.Relational. Install/reference Microsoft.EntityFrameworkCore.Relational 11.0.0-rc.3.26522.148 directly to project Sample.Api to resolve this issue.',
                '/ws/Sample.Api.csproj :  Sample.Api -> Npgsql.EntityFrameworkCore.PostgreSQL 11.0.0-rc.2 -> Microsoft.EntityFrameworkCore.Relational (= 11.0.0-rc.2.26504.105).',
            ].join('\n');
            sandbox.stub(TaskExecutorDefault, 'ExecuteCommandAsync').rejects(
                new DotnetError('dotnet exited with code 1', output)
            );
            stubCoreCall('classifyDotnetFailure', () => ({
                Kind: 'RestoreConflict',
                Summary: 'NU1107 Microsoft.EntityFrameworkCore.Relational',
                Hint: '',
                Detail: output,
                Conflicts: [{
                    Code: 'NU1107',
                    PackageId: 'Microsoft.EntityFrameworkCore.Relational',
                    SuggestedVersion: '11.0.0-rc.3.26522.148',
                    Message: 'Version conflict detected for Microsoft.EntityFrameworkCore.Relational.',
                    Chains: [
                        'Sample.Api -> Npgsql.EntityFrameworkCore.PostgreSQL 11.0.0-rc.2 -> Microsoft.EntityFrameworkCore.Relational (= 11.0.0-rc.2.26504.105).',
                    ],
                }],
            }));

            const api = createHostAPI();
            const result = await api.batchUpdatePackagesAsync({
                Updates: [{
                    PackageId: 'Microsoft.EntityFrameworkCore.Relational',
                    Version: '11.0.0-rc.3.26522.148',
                    ProjectPaths: [projectPath],
                    Scope: 'unconditional',
                }],
                Transactional: true,
                SkipRestore: false,
            });

            assert.ok(result.ok, result.ok ? '' : result.error);
            assert.strictEqual(result.value.RolledBack, true);
            assert.deepStrictEqual(
                result.value.ConflictingPackages,
                ['Microsoft.EntityFrameworkCore.Relational'],
                'the contested package is a batch row, so the UI can offer a retry without it'
            );
        });

        test('streams the restore stage into the job progress', async () => {
            setupWorkspace('unconditional-plus-conditional.props');
            let releaseRestore!: () => void;
            const restoreGate = new Promise<void>((resolve) => { releaseRestore = resolve; });

            sandbox.stub(TaskExecutorDefault, 'ExecuteCommandAsync').callsFake(
                async (_command: string, args: string[], _operationId, _signal, _timeout, onProgress) => {
                    if (args[0] === 'restore') {
                        onProgress?.({ stage: 'Restoring packages...', percent: 40 });
                        await restoreGate;
                    }
                }
            );

            const api = createHostAPI();
            const started = await api.startBatchUpdateAsync({
                Updates: [{
                    PackageId: 'Pkg.Shared',
                    Version: '1.5.0',
                    ProjectPaths: [projectPath],
                    Scope: 'unconditional',
                }],
                Transactional: true,
                SkipRestore: false,
            });
            assert.ok(started.ok, started.ok ? '' : started.error);

            let status = await api.getJobAsync({ JobId: started.value.JobId });
            for (let i = 0; i < 400; i += 1) {
                if (status.ok && status.value.Stage.includes('Restoring packages')) break;
                await new Promise((resolve) => setTimeout(resolve, 5));
                status = await api.getJobAsync({ JobId: started.value.JobId });
            }

            assert.ok(status.ok);
            assert.match(status.value.Stage, /Restoring packages\.\.\. — App\.csproj \(1\/1\)/);
            assert.ok(status.value.Percent >= 80 && status.value.Percent <= 95, `percent ${status.value.Percent}`);

            releaseRestore();
            const finished = await waitForJobAsync(api, started.value.JobId);
            assert.strictEqual(batchJob(finished).State, 'completed');
        });

        test('reports an unknown job id and refuses to cancel one', async () => {
            const api = createHostAPI();

            const status = await api.getJobAsync({ JobId: 'missing' });
            assert.strictEqual(status.ok, false);

            const cancelled = await api.cancelJobAsync({ JobId: 'missing' });
            assert.strictEqual(cancelled.ok, false);
        });
    });

    // ----------------------------------------------------------------
    // Batched solution restore
    // ----------------------------------------------------------------
    suite('batched solution restore', () => {
        let workspaceDir: string;
        /** Every `dotnet` invocation, so the tests can count restores and name their target. */
        let commands: string[][];

        setup(() => {
            workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'host-solution-restore-'));
            commands = [];
            sandbox.stub(vscode.workspace, 'workspaceFolders').value([{ uri: { fsPath: workspaceDir } }]);
            fs.writeFileSync(
                path.join(workspaceDir, 'Directory.Packages.props'),
                [
                    '<Project>',
                    '  <PropertyGroup>',
                    '    <ManagePackageVersionsCentrally>true</ManagePackageVersionsCentrally>',
                    '  </PropertyGroup>',
                    '  <ItemGroup>',
                    '    <PackageVersion Include="Pkg.Shared" Version="1.0.0" />',
                    '  </ItemGroup>',
                    '</Project>',
                ].join('\n'),
                'utf8'
            );
            stubCpmReader(
                sandbox,
                cpmMap({ unconditional: { 'Pkg.Shared': '1.0.0' } }),
                path.join(workspaceDir, 'Directory.Packages.props')
            );
        });

        teardown(() => {
            if (workspaceDir) {
                fs.rmSync(workspaceDir, { recursive: true, force: true });
            }
        });

        function writeProject(fileName: string): string {
            const projectPath = path.join(workspaceDir, fileName);
            fs.writeFileSync(
                projectPath,
                '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net10.0</TargetFramework><ManagePackageVersionsCentrally>true</ManagePackageVersionsCentrally></PropertyGroup><ItemGroup><PackageReference Include="Pkg.Shared" /></ItemGroup></Project>',
                'utf8'
            );
            return projectPath;
        }

        /** A real `.slnx` naming the given project files, relative to the workspace directory. */
        function writeSolution(fileName: string, projectFileNames: string[]): string {
            const solutionPath = path.join(workspaceDir, fileName);
            fs.writeFileSync(
                solutionPath,
                [
                    '<Solution>',
                    ...projectFileNames.map((name) => `  <Project Path="${name}" />`),
                    '</Solution>',
                ].join('\n'),
                'utf8'
            );
            return solutionPath;
        }

        /** Answers solution discovery with exactly these files, the way the workspace roots do. */
        function stubSolutions(...solutionPaths: string[]): void {
            sandbox.stub(vscode.workspace, 'findFiles').callsFake(
                (async (include: vscode.GlobPattern) => (
                    include === '*.{sln,slnx}'
                        ? solutionPaths.map((fsPath) => ({ fsPath } as vscode.Uri))
                        : []
                )) as typeof vscode.workspace.findFiles
            );
        }

        function stubDotnet(behaviour?: (args: string[]) => Promise<void>): void {
            sandbox.stub(TaskExecutorDefault, 'ExecuteCommandAsync').callsFake(
                async (_command: string, args: string[]) => {
                    commands.push(args);
                    await behaviour?.(args);
                }
            );
        }

        /** The target of every `dotnet restore`, in the order they ran. */
        function restores(): string[] {
            return commands
                .filter((args) => args[0] === 'restore')
                .map((args) => (args[1] ?? '').replace(/\\/g, '/'));
        }

        function runTransactionalBatchAsync(projectPaths: string[]): Promise<Result<BatchUpdateResponse>> {
            const api = createHostAPI();
            return api.batchUpdatePackagesAsync({
                Updates: [{
                    PackageId: 'Pkg.Shared',
                    Version: '1.5.0',
                    ProjectPaths: projectPaths,
                    Scope: 'unconditional',
                }],
                Transactional: true,
                SkipRestore: false,
            });
        }

        test('restores the owning solution once for a batch across its projects', async () => {
            const projects = ['A.csproj', 'B.csproj', 'C.csproj'].map((name) => writeProject(name));
            const solutionPath = writeSolution('App.slnx', ['A.csproj', 'B.csproj', 'C.csproj']);
            stubSolutions(solutionPath);
            stubDotnet();

            const result = await runTransactionalBatchAsync(projects);

            assert.ok(result.ok, result.ok ? '' : result.error);
            assert.strictEqual(result.value.RolledBack, undefined);
            assert.deepStrictEqual(
                restores(),
                [solutionPath.replace(/\\/g, '/')],
                'one solution restore covers every project of that solution'
            );
        });

        test('restores each of two solutions once when the batch spans both', async () => {
            const projects = ['A.csproj', 'B.csproj', 'C.csproj', 'D.csproj']
                .map((name) => writeProject(name));
            const first = writeSolution('First.slnx', ['A.csproj', 'B.csproj']);
            const second = writeSolution('Second.slnx', ['C.csproj', 'D.csproj']);
            stubSolutions(first, second);
            stubDotnet();

            const result = await runTransactionalBatchAsync(projects);

            assert.ok(result.ok, result.ok ? '' : result.error);
            assert.deepStrictEqual(restores(), [
                first.replace(/\\/g, '/'),
                second.replace(/\\/g, '/'),
            ]);
        });

        test('restores a project outside every solution on its own', async () => {
            const inSolution = writeProject('A.csproj');
            const outside = writeProject('Outside.csproj');
            const solutionPath = writeSolution('App.slnx', ['A.csproj']);
            stubSolutions(solutionPath);
            stubDotnet();

            const result = await runTransactionalBatchAsync([inSolution, outside]);

            assert.ok(result.ok, result.ok ? '' : result.error);
            assert.deepStrictEqual(restores(), [
                solutionPath.replace(/\\/g, '/'),
                outside.replace(/\\/g, '/'),
            ]);
        });

        test('falls back to per-project restores when the solution restore fails', async () => {
            const first = writeProject('A.csproj');
            const second = writeProject('B.csproj');
            const solutionPath = writeSolution('App.slnx', ['A.csproj', 'B.csproj']);
            stubSolutions(solutionPath);
            const failureOutput = `${first.replace(/\\/g, '/')} : error NU1101: Unable to find package Pkg.Shared.`;
            stubDotnet(async () => {
                throw new DotnetError('dotnet restore failed', failureOutput);
            });

            const api = createHostAPI();
            const result = await api.restoreProjectsAsync({ ProjectPaths: [first, second] });

            assert.strictEqual(result.ok, false);
            assert.deepStrictEqual(
                restores(),
                [
                    solutionPath.replace(/\\/g, '/'),
                    first.replace(/\\/g, '/'),
                    second.replace(/\\/g, '/'),
                ],
                'the failed solution restore is followed by one restore per project'
            );
            const error = result.ok ? '' : result.error;
            assert.match(error, /Restore failed for 2 project\(s\)/);
            assert.ok(
                error.includes(path.basename(first)),
                `the failing project is named: ${error}`
            );
        });

        test('a single-project request restores that project instead of its solution', async () => {
            const projectPath = writeProject('A.csproj');
            const solutionPath = writeSolution('App.slnx', ['A.csproj']);
            stubSolutions(solutionPath);
            stubDotnet();

            const api = createHostAPI();
            const result = await api.restoreProjectsAsync({ ProjectPaths: [projectPath] });

            assert.ok(result.ok, result.ok ? '' : result.error);
            assert.deepStrictEqual(restores(), [projectPath.replace(/\\/g, '/')]);
        });
    });

    // ----------------------------------------------------------------
    // Dependency-aware update suggestions
    // ----------------------------------------------------------------
    suite('dependency-aware updates', () => {
        let workspaceDir: string;
        let projectPath: string;

        setup(() => {
            workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'host-constraints-'));
            projectPath = path.join(workspaceDir, 'App.csproj');
            fs.writeFileSync(projectPath, '<Project Sdk="Microsoft.NET.Sdk"></Project>');
            fs.mkdirSync(path.join(workspaceDir, 'obj'), { recursive: true });
            fs.writeFileSync(
                path.join(workspaceDir, 'obj', 'project.assets.json'),
                JSON.stringify({
                    libraries: {
                        'Microsoft.EntityFrameworkCore.Relational/11.0.0-rc.1.26425.128': { type: 'package' },
                        'Npgsql.EntityFrameworkCore.PostgreSQL/11.0.0-rc.2': { type: 'package' },
                    },
                    targets: {
                        'net11.0': {
                            'Npgsql.EntityFrameworkCore.PostgreSQL/11.0.0-rc.2': {
                                dependencies: {
                                    'Microsoft.EntityFrameworkCore.Relational': '11.0.0-rc.2.26504.105',
                                },
                            },
                        },
                    },
                })
            );

            sandbox.stub(vscode.workspace, 'workspaceFolders').value([{ uri: { fsPath: workspaceDir } }]);
            sandbox.stub(vscode.workspace, 'getConfiguration').returns({
                get: () => undefined,
            } as unknown as vscode.WorkspaceConfiguration);
            sandbox.stub(CpmReader, 'GetFrameworkPackageMapAsync').resolves(null);
            sandbox.stub(NuGetConfigResolver, 'GetSourcesAndDecodePasswordsAsync').resolves([
                { Name: 'nuget.org', Url: 'https://api.nuget.org/v3/index.json' },
            ]);
        });

        teardown(() => {
            fs.rmSync(workspaceDir, { recursive: true, force: true });
        });

        test('caps the suggested EF Core version to the pin declared by the installed provider', async () => {
            const project = {
                Name: 'App',
                Path: projectPath,
                CpmEnabled: false,
                Packages: [{
                    Id: 'Microsoft.EntityFrameworkCore.Relational',
                    Version: '11.0.0-rc.1.26425.128',
                    IsPinned: false,
                    CpmResolutions: [{
                        Tfm: 'net11.0',
                        Version: '11.0.0-rc.1.26425.128',
                        Condition: '',
                        ConditionLabel: 'net11.0',
                        Matched: true,
                    }],
                }, {
                    Id: 'Npgsql.EntityFrameworkCore.PostgreSQL',
                    Version: '11.0.0-rc.2',
                    IsPinned: false,
                    CpmResolutions: [{
                        Tfm: 'net11.0',
                        Version: '11.0.0-rc.2',
                        Condition: '',
                        ConditionLabel: 'net11.0',
                        Matched: true,
                    }],
                }],
            } as unknown as Project;
            stubProjectParsing(() => project);
            sandbox.stub(vscode.workspace, 'findFiles').resolves([{ fsPath: projectPath } as vscode.Uri]);

            const relationalVersions = [
                '11.0.0-rc.1.26425.128',
                '11.0.0-rc.2.26504.105',
                '11.0.0-rc.3.26522.148',
            ];
            const providerDependencies = {
                dependencies: {
                    frameworks: {
                        'net11.0': [{
                            package: 'Microsoft.EntityFrameworkCore.Relational',
                            versionRange: '[11.0.0-rc.2.26504.105]',
                        }],
                    },
                },
            };
            sandbox.stub(nugetApiFactory, 'GetSourceApiAsync').resolves({
                GetPackagesAsync: async (id: string) => ({
                    data: [{
                        Name: id,
                        Version: relationalVersions[relationalVersions.length - 1],
                        Versions: relationalVersions.map((version) => ({ Version: version, Id: `leaf-${version}` })),
                    }],
                }),
                GetPackageAsync: async () => ({
                    data: {
                        Name: 'Npgsql.EntityFrameworkCore.PostgreSQL',
                        Versions: [{ Version: '11.0.0-rc.2', Id: 'leaf-npgsql' }],
                    },
                }),
                GetPackageDetailsAsync: async () => ({ data: providerDependencies }),
            } as unknown as Awaited<ReturnType<typeof nugetApiFactory.GetSourceApiAsync>>);

            const api = createHostAPI();
            const result = await api.getOutdatedPackagesAsync({ ForceReload: false, Prerelease: true });

            assert.ok(result.ok, result.ok ? '' : result.error);
            const row = result.value.Packages.find((pkg) => pkg.Id === 'Microsoft.EntityFrameworkCore.Relational');
            assert.ok(row, 'the safe update must still be offered');
            assert.strictEqual(row!.LatestVersion, '11.0.0-rc.2.26504.105');
            assert.strictEqual(row!.LatestOverallVersion, '11.0.0-rc.3.26522.148');
            assert.deepStrictEqual(row!.BlockedBy, [{
                PackageId: 'Npgsql.EntityFrameworkCore.PostgreSQL',
                InstalledVersion: '11.0.0-rc.2',
                Range: '[11.0.0-rc.2.26504.105]',
            }]);
        });

        test('lists a fully blocked package with the version and the pinning dependency', async () => {
            const project = {
                Name: 'App',
                Path: projectPath,
                CpmEnabled: false,
                Packages: [{
                    Id: 'Microsoft.EntityFrameworkCore.Relational',
                    Version: '11.0.0-rc.2.26504.105',
                    IsPinned: false,
                    CpmResolutions: [{
                        Tfm: 'net11.0',
                        Version: '11.0.0-rc.2.26504.105',
                        Condition: '',
                        ConditionLabel: 'net11.0',
                        Matched: true,
                    }],
                }, {
                    Id: 'Npgsql.EntityFrameworkCore.PostgreSQL',
                    Version: '11.0.0-rc.2',
                    IsPinned: false,
                    CpmResolutions: [{
                        Tfm: 'net11.0',
                        Version: '11.0.0-rc.2',
                        Condition: '',
                        ConditionLabel: 'net11.0',
                        Matched: true,
                    }],
                }],
            } as unknown as Project;
            stubProjectParsing(() => project);
            sandbox.stub(vscode.workspace, 'findFiles').resolves([{ fsPath: projectPath } as vscode.Uri]);

            const relationalVersions = [
                '11.0.0-rc.1.26425.128',
                '11.0.0-rc.2.26504.105',
                '11.0.0-rc.3.26522.148',
            ];
            sandbox.stub(nugetApiFactory, 'GetSourceApiAsync').resolves({
                GetPackagesAsync: async (id: string) => ({
                    data: [{
                        Name: id,
                        Version: relationalVersions[relationalVersions.length - 1],
                        Versions: relationalVersions.map((version) => ({ Version: version, Id: `leaf-${version}` })),
                    }],
                }),
                GetPackageAsync: async () => ({
                    data: {
                        Name: 'Npgsql.EntityFrameworkCore.PostgreSQL',
                        Versions: [{ Version: '11.0.0-rc.2', Id: 'leaf-npgsql' }],
                    },
                }),
                GetPackageDetailsAsync: async () => ({
                    data: {
                        dependencies: {
                            frameworks: {
                                'net11.0': [{
                                    package: 'Microsoft.EntityFrameworkCore.Relational',
                                    versionRange: '[11.0.0-rc.2.26504.105]',
                                }],
                            },
                        },
                    },
                }),
            } as unknown as Awaited<ReturnType<typeof nugetApiFactory.GetSourceApiAsync>>);

            const api = createHostAPI();
            const result = await api.getOutdatedPackagesAsync({ ForceReload: false, Prerelease: true });

            assert.ok(result.ok, result.ok ? '' : result.error);
            const row = result.value.Packages.find((pkg) => pkg.Id === 'Microsoft.EntityFrameworkCore.Relational');
            assert.strictEqual(row, undefined, 'no unsafe version may be offered');

            const blocked = result.value.BlockedPackages?.find(
                (pkg) => pkg.Id === 'Microsoft.EntityFrameworkCore.Relational'
            );
            assert.ok(blocked, 'the conflict must stay visible');
            assert.strictEqual(blocked!.InstalledVersion, '11.0.0-rc.2.26504.105');
            assert.strictEqual(blocked!.BlockedVersion, '11.0.0-rc.3.26522.148');
            assert.match(blocked!.Reason, /Npgsql\.EntityFrameworkCore\.PostgreSQL/);
            assert.deepStrictEqual(blocked!.BlockedBy, [{
                PackageId: 'Npgsql.EntityFrameworkCore.PostgreSQL',
                InstalledVersion: '11.0.0-rc.2',
                Range: '[11.0.0-rc.2.26504.105]',
            }]);
        });

        // Fixtures for the per-target graph: one entry per restored target, the shape restore writes.
        type AssetsEntry = {
            id: string;
            version: string;
            type?: 'package' | 'project';
            dependencies?: Record<string, string>;
        };

        type AssetsFixture = {
            /** Target key (`net10.0`, `net10.0-windows10.0.26100.0/win-x64`, ...) to its entries. */
            targets: Record<string, AssetsEntry[]>;
            /** RID-less framework key to the ids the project references directly. Omitted: no direct section. */
            direct?: Record<string, string[]>;
            /** RID-less framework key to `centralPackageVersions`. */
            central?: Record<string, Record<string, string>>;
            /** `restore.centralPackageTransitivePinningEnabled`. */
            transitivePinning?: boolean;
        };

        function writeAssetsFixture(dir: string, fixture: AssetsFixture): void {
            const libraries: Record<string, { type: string }> = {};
            const targets: Record<string, Record<string, Record<string, unknown>>> = {};
            for (const [targetKey, entries] of Object.entries(fixture.targets)) {
                const target: Record<string, Record<string, unknown>> = {};
                for (const entry of entries) {
                    const key = `${entry.id}/${entry.version}`;
                    const type = entry.type ?? 'package';
                    libraries[key] = { type };
                    target[key] = entry.dependencies ? { type, dependencies: entry.dependencies } : { type };
                }
                targets[targetKey] = target;
            }

            const json: Record<string, unknown> = { version: 3, libraries, targets };
            if (fixture.direct || fixture.central || fixture.transitivePinning !== undefined) {
                json.project = projectSection(fixture);
            }
            fs.mkdirSync(path.join(dir, 'obj'), { recursive: true });
            fs.writeFileSync(path.join(dir, 'obj', 'project.assets.json'), JSON.stringify(json));
        }

        function projectSection(fixture: AssetsFixture): Record<string, unknown> {
            const keys = new Set([...Object.keys(fixture.direct ?? {}), ...Object.keys(fixture.central ?? {})]);
            const frameworks: Record<string, Record<string, unknown>> = {};
            for (const key of keys) {
                frameworks[key] = { targetAlias: key };
                if (fixture.direct?.[key]) {
                    // The host reads only the ids of the direct section; the range is what restore prints.
                    frameworks[key].dependencies = Object.fromEntries(
                        fixture.direct[key].map((id) => [id, { target: 'Package', version: '[0.0.0, )' }])
                    );
                }
                if (fixture.central?.[key]) frameworks[key].centralPackageVersions = fixture.central[key];
            }
            return {
                frameworks,
                restore: { centralPackageTransitivePinningEnabled: fixture.transitivePinning === true },
            };
        }

        /** The shared `PackageVersion` line, which applies to every framework. */
        function sharedRow(version: string): Record<string, unknown> {
            return { Tfm: '', Version: version, Condition: '', ConditionLabel: '', Matched: true };
        }

        /** A conditional version line; `tfms` lists every requested framework the condition matches. */
        function conditionRow(tfm: string, version: string, tfms: string[]): Record<string, unknown> {
            return {
                Tfm: tfm,
                Tfms: tfms,
                Version: version,
                Condition: `$(TargetFramework.StartsWith('${tfm}'))`,
                ConditionLabel: tfm,
                Matched: true,
            };
        }

        function scanProjectFixture(
            name: string,
            projectPath: string,
            packages: Array<[string, Array<Record<string, unknown>>]>,
            targetFrameworks: string[]
        ): Project {
            return {
                Name: name,
                Path: projectPath,
                CpmEnabled: true,
                TargetFrameworks: targetFrameworks,
                Packages: packages.map(([id, rows]) => ({
                    Id: id,
                    Version: String(rows[0]?.Version),
                    IsPinned: false,
                    VersionSource: 'central',
                    CpmResolutions: rows,
                })),
            } as unknown as Project;
        }

        /** Writes a sibling project next to the App project and returns its path. */
        function addSiblingProject(name: string): string {
            const dir = path.join(workspaceDir, name);
            fs.mkdirSync(dir, { recursive: true });
            const file = path.join(dir, `${name}.csproj`);
            fs.writeFileSync(file, '<Project Sdk="Microsoft.NET.Sdk"></Project>');
            return file;
        }

        /** Makes the given projects the workspace: discovery finds them and the core "parses" them. */
        function resolveProjects(projects: Project[]): void {
            stubProjectParsing((projectPath) => projects.find((project) => project.Path === projectPath) ?? null);
            sandbox.stub(vscode.workspace, 'findFiles').resolves(
                projects.map((project) => ({ fsPath: project.Path }) as vscode.Uri)
            );
        }

        type CatalogDependency = { package: string; versionRange: string };
        /** Package id -> version -> framework -> the dependencies that version declares. */
        type Catalog = Record<string, Record<string, Record<string, CatalogDependency[]>>>;

        function stubNuGetCatalog(catalog: Catalog): void {
            const find = (packageId: string): [string, Catalog[string]] | undefined =>
                Object.entries(catalog).find(([id]) => id.toLowerCase() === packageId.toLowerCase());
            const leaves = (id: string, versions: Catalog[string]): Array<{ Version: string; Id: string }> =>
                Object.keys(versions).map((version) => ({ Version: version, Id: `leaf-${id}-${version}` }));
            const api = {
                GetPackagesAsync: async (packageId: string) => {
                    const hit = find(packageId);
                    if (!hit) return { data: [] };
                    const [id, versions] = hit;
                    const list = Object.keys(versions);
                    return {
                        data: [{ Name: id, Version: list[list.length - 1], Versions: leaves(id, versions) }],
                    };
                },
                GetPackageAsync: async (packageId: string) => {
                    const hit = find(packageId);
                    return {
                        data: { Name: hit?.[0] ?? packageId, Versions: hit ? leaves(hit[0], hit[1]) : [] },
                    };
                },
                GetPackageDetailsAsync: async (packageId: string, version: string) => ({
                    data: { dependencies: { frameworks: find(packageId)?.[1][version] ?? {} } },
                }),
            };
            sandbox.stub(nugetApiFactory, 'GetSourceApiAsync').resolves(
                api as unknown as Awaited<ReturnType<typeof nugetApiFactory.GetSourceApiAsync>>
            );
        }

        async function scanOutdatedAsync() {
            return createHostAPI().getOutdatedPackagesAsync({ ForceReload: false, Prerelease: true });
        }

        /** The EF Core shape from the report: Relational is 10.x for net10; Identity 11.0.1 needs net11 Relational. */
        function efCoreFixture(net11RelationalVersion: string): AssetsFixture {
            const relational = 'Microsoft.EntityFrameworkCore.Relational';
            const identity = 'Microsoft.AspNetCore.Identity.EntityFrameworkCore';
            return {
                targets: {
                    'net10.0': [{ id: relational, version: '10.0.15' }],
                    'net11.0': [
                        { id: relational, version: net11RelationalVersion },
                        { id: identity, version: '11.0.1', dependencies: { [relational]: '[11.0.1, )' } },
                    ],
                },
                direct: { 'net10.0': [relational], 'net11.0': [relational, identity] },
            };
        }

        test('a net10 row is not blocked by a net11-only parent (EF Core Relational)', async () => {
            const relational = 'Microsoft.EntityFrameworkCore.Relational';
            const identity = 'Microsoft.AspNetCore.Identity.EntityFrameworkCore';
            resolveProjects([scanProjectFixture('App', projectPath, [
                [relational, [conditionRow('net10.0', '10.0.15', ['net10.0'])]],
                [identity, [conditionRow('net11.0', '11.0.1', ['net11.0'])]],
            ], ['net10.0', 'net11.0'])]);
            writeAssetsFixture(workspaceDir, efCoreFixture('11.0.1'));
            stubNuGetCatalog({
                [relational]: { '10.0.15': {}, '10.0.16': {}, '11.0.0': {}, '11.0.1': {} },
                [identity]: { '11.0.1': { 'net11.0': [{ package: relational, versionRange: '[11.0.1, )' }] } },
            });

            const result = await scanOutdatedAsync();

            assert.ok(result.ok, result.ok ? '' : result.error);
            const row = result.value.Packages.find((pkg) => pkg.Id === relational);
            assert.ok(row, 'the net10 update must be offered');
            assert.strictEqual(row!.LatestVersion, '10.0.16');
            assert.strictEqual(
                (result.value.BlockedPackages ?? []).some((pkg) => pkg.Id === relational),
                false,
                'Identity.EntityFrameworkCore only exists in the net11 target and must not hold net10 back'
            );
        });

        test('a net10 row of a multi-target project ignores the net11 parent (DependencyInjection, RID and platform keys)', async () => {
            const di = 'Microsoft.Extensions.DependencyInjection';
            const hosting = 'Microsoft.Extensions.Hosting';
            const net10Windows = 'net10.0-windows10.0.26100.0';
            const net10Entries: AssetsEntry[] = [
                { id: di, version: '10.0.15' },
                { id: hosting, version: '10.0.15', dependencies: { [di]: '[10.0.15, )' } },
            ];
            resolveProjects([scanProjectFixture('App', projectPath, [
                [di, [conditionRow('net10.0', '10.0.15', ['net10.0', net10Windows])]],
            ], ['net10.0', net10Windows, 'net11.0-windows'])]);
            writeAssetsFixture(workspaceDir, {
                targets: {
                    'net10.0': net10Entries,
                    [net10Windows]: net10Entries,
                    [`${net10Windows}/win-x64`]: net10Entries,
                    'net11.0-windows': [
                        { id: di, version: '11.0.1' },
                        { id: hosting, version: '11.0.1', dependencies: { [di]: '[11.0.1, )' } },
                    ],
                },
                direct: { 'net10.0': [di], [net10Windows]: [di], 'net11.0-windows': [di] },
            });
            stubNuGetCatalog({
                [di]: { '10.0.15': {}, '10.0.16': {}, '11.0.1': {} },
                [hosting]: {
                    '10.0.15': {
                        'net10.0': [{ package: di, versionRange: '[10.0.15, )' }],
                        [net10Windows]: [{ package: di, versionRange: '[10.0.15, )' }],
                    },
                    '11.0.1': { 'net11.0-windows': [{ package: di, versionRange: '[11.0.1, )' }] },
                },
            });

            const result = await scanOutdatedAsync();

            assert.ok(result.ok, result.ok ? '' : result.error);
            const row = result.value.Packages.find((pkg) => pkg.Id === di);
            assert.ok(row, 'the net10 update must be offered');
            assert.strictEqual(row!.LatestVersion, '10.0.16');
            assert.strictEqual((result.value.BlockedPackages ?? []).some((pkg) => pkg.Id === di), false);
        });

        test('an unconditional row is not blocked by a sibling project that does not reference it', async () => {
            const pkcs = 'System.Security.Cryptography.Pkcs';
            const xml = 'System.Security.Cryptography.Xml';
            const packaging = 'NuGet.Packaging';
            const consumerPath = addSiblingProject('Consumer');
            resolveProjects([
                scanProjectFixture('App', projectPath, [[pkcs, [sharedRow('10.0.15')]]], ['net10.0']),
                scanProjectFixture('Consumer', consumerPath, [[xml, [sharedRow('11.0.0')]]], ['net10.0']),
            ]);
            writeAssetsFixture(workspaceDir, {
                targets: {
                    'net10.0': [
                        { id: pkcs, version: '10.0.15' },
                        { id: packaging, version: '8.0.0', dependencies: { [pkcs]: '[8.0.1, )' } },
                    ],
                },
                direct: { 'net10.0': [pkcs] },
            });
            writeAssetsFixture(path.dirname(consumerPath), {
                targets: {
                    'net10.0': [
                        { id: xml, version: '11.0.0', dependencies: { [pkcs]: '[11.0.0, )' } },
                        { id: pkcs, version: '10.0.15' },
                    ],
                },
                direct: { 'net10.0': [xml] },
            });
            stubNuGetCatalog({
                [pkcs]: { '10.0.15': {}, '10.0.16': {} },
                [xml]: { '11.0.0': { 'net10.0': [{ package: pkcs, versionRange: '[11.0.0, )' }] } },
                [packaging]: { '8.0.0': { 'net10.0': [{ package: pkcs, versionRange: '[8.0.1, )' }] } },
            });

            const result = await scanOutdatedAsync();

            assert.ok(result.ok, result.ok ? '' : result.error);
            const row = result.value.Packages.find((pkg) => pkg.Id === pkcs);
            assert.ok(row, 'Pkcs 10.0.16 must be offered: the Xml parent lives in a project that never references Pkcs');
            assert.strictEqual(row!.LatestVersion, '10.0.16');
            assert.strictEqual((result.value.BlockedPackages ?? []).some((pkg) => pkg.Id === pkcs), false);
        });

        test('a blocked row lists only the ranges that reject the offered version', async () => {
            const pkcs = 'System.Security.Cryptography.Pkcs';
            const xml = 'System.Security.Cryptography.Xml';
            const packaging = 'NuGet.Packaging';
            resolveProjects([scanProjectFixture('App', projectPath, [[pkcs, [sharedRow('10.0.15')]]], ['net10.0'])]);
            writeAssetsFixture(workspaceDir, {
                targets: {
                    'net10.0': [
                        { id: pkcs, version: '10.0.15' },
                        { id: packaging, version: '8.0.0', dependencies: { [pkcs]: '[8.0.1, )' } },
                        { id: xml, version: '11.0.0', dependencies: { [pkcs]: '[11.0.0, )' } },
                    ],
                },
                direct: { 'net10.0': [pkcs] },
            });
            stubNuGetCatalog({
                [pkcs]: { '10.0.15': {}, '10.0.16': {} },
                [xml]: { '11.0.0': { 'net10.0': [{ package: pkcs, versionRange: '[11.0.0, )' }] } },
                [packaging]: { '8.0.0': { 'net10.0': [{ package: pkcs, versionRange: '[8.0.1, )' }] } },
            });

            const result = await scanOutdatedAsync();

            assert.ok(result.ok, result.ok ? '' : result.error);
            const blocked = result.value.BlockedPackages?.find((pkg) => pkg.Id === pkcs);
            assert.ok(blocked, 'Xml 11.0.0 holds Pkcs at 10.0.15');
            assert.deepStrictEqual(blocked!.BlockedBy, [{
                PackageId: xml,
                InstalledVersion: '11.0.0',
                Range: '[11.0.0, )',
            }], 'the satisfied NuGet.Packaging range must not be listed');
            assert.strictEqual(blocked!.Reason, 'System.Security.Cryptography.Xml 11.0.0 requires [11.0.0, )');
        });

        test('still blocked: a same-framework parent with an exact range holds the row', async () => {
            const di = 'Microsoft.Extensions.DependencyInjection';
            const hosting = 'Microsoft.Extensions.Hosting';
            resolveProjects([scanProjectFixture('App', projectPath, [
                [di, [conditionRow('net10.0', '10.0.15', ['net10.0'])]],
            ], ['net10.0', 'net11.0'])]);
            writeAssetsFixture(workspaceDir, {
                targets: {
                    'net10.0': [
                        { id: di, version: '10.0.15' },
                        { id: hosting, version: '10.0.15', dependencies: { [di]: '[10.0.15]' } },
                    ],
                    'net11.0': [
                        { id: di, version: '11.0.1' },
                        { id: hosting, version: '11.0.1', dependencies: { [di]: '[11.0.1, )' } },
                    ],
                },
                direct: { 'net10.0': [di], 'net11.0': [di] },
            });
            stubNuGetCatalog({
                [di]: { '10.0.15': {}, '10.0.16': {}, '11.0.1': {} },
                [hosting]: {
                    '10.0.15': { 'net10.0': [{ package: di, versionRange: '[10.0.15]' }] },
                    '11.0.1': { 'net11.0': [{ package: di, versionRange: '[11.0.1, )' }] },
                },
            });

            const result = await scanOutdatedAsync();

            assert.ok(result.ok, result.ok ? '' : result.error);
            assert.strictEqual(result.value.Packages.some((pkg) => pkg.Id === di), false, 'no unsafe version may be offered');
            const blocked = result.value.BlockedPackages?.find((pkg) => pkg.Id === di);
            assert.ok(blocked, 'the net10 conflict must stay visible');
            assert.ok(
                blocked!.BlockedBy?.some((entry) => entry.PackageId === hosting && entry.Range === '[10.0.15]'),
                'the net10 Hosting pin is the reason'
            );
        });

        test('still blocked: a sibling project holds the package at its central version under transitive pinning', async () => {
            const pkcs = 'System.Security.Cryptography.Pkcs';
            const xml = 'System.Security.Cryptography.Xml';
            const consumerPath = addSiblingProject('Consumer');
            resolveProjects([
                scanProjectFixture('App', projectPath, [[pkcs, [sharedRow('10.0.15')]]], ['net10.0']),
                scanProjectFixture('Consumer', consumerPath, [[xml, [sharedRow('11.0.0')]]], ['net10.0']),
            ]);
            writeAssetsFixture(workspaceDir, {
                targets: { 'net10.0': [{ id: pkcs, version: '10.0.15' }] },
                direct: { 'net10.0': [pkcs] },
            });
            writeAssetsFixture(path.dirname(consumerPath), {
                targets: {
                    'net10.0': [
                        { id: xml, version: '11.0.0', dependencies: { [pkcs]: '[11.0.0, )' } },
                        { id: pkcs, version: '10.0.15' },
                    ],
                },
                direct: { 'net10.0': [xml] },
                central: { 'net10.0': { [pkcs]: '10.0.15', [xml]: '11.0.0' } },
                transitivePinning: true,
            });
            stubNuGetCatalog({
                [pkcs]: { '10.0.15': {}, '10.0.16': {} },
                [xml]: { '11.0.0': { 'net10.0': [{ package: pkcs, versionRange: '[11.0.0, )' }] } },
            });

            const result = await scanOutdatedAsync();

            assert.ok(result.ok, result.ok ? '' : result.error);
            const blocked = result.value.BlockedPackages?.find((pkg) => pkg.Id === pkcs);
            assert.ok(blocked, 'the pinned Consumer graph keeps Pkcs at 10.0.15');
            assert.ok(blocked!.BlockedBy?.some((entry) => entry.PackageId === xml));
        });

        test('still blocked: a sibling reaches the package through a project reference', async () => {
            const pkcs = 'System.Security.Cryptography.Pkcs';
            const xml = 'System.Security.Cryptography.Xml';
            const consumerPath = addSiblingProject('Consumer');
            resolveProjects([
                scanProjectFixture('App', projectPath, [[pkcs, [sharedRow('10.0.15')]]], ['net10.0']),
                scanProjectFixture('Consumer', consumerPath, [[xml, [sharedRow('11.0.0')]]], ['net10.0']),
            ]);
            writeAssetsFixture(workspaceDir, {
                targets: { 'net10.0': [{ id: pkcs, version: '10.0.15' }] },
                direct: { 'net10.0': [pkcs] },
            });
            writeAssetsFixture(path.dirname(consumerPath), {
                targets: {
                    'net10.0': [
                        { id: 'Lib', version: '1.0.0', type: 'project', dependencies: { [pkcs]: '10.0.15' } },
                        { id: pkcs, version: '10.0.15' },
                        { id: xml, version: '11.0.0', dependencies: { [pkcs]: '[11.0.0, )' } },
                    ],
                },
                direct: { 'net10.0': [xml] },
            });
            stubNuGetCatalog({
                [pkcs]: { '10.0.15': {}, '10.0.16': {} },
                [xml]: { '11.0.0': { 'net10.0': [{ package: pkcs, versionRange: '[11.0.0, )' }] } },
            });

            const result = await scanOutdatedAsync();

            assert.ok(result.ok, result.ok ? '' : result.error);
            const blocked = result.value.BlockedPackages?.find((pkg) => pkg.Id === pkcs);
            assert.ok(blocked, 'Lib brings Pkcs 10.0.15 into Consumer, so Xml constrains it');
            assert.ok(blocked!.BlockedBy?.some((entry) => entry.PackageId === xml));
        });

        test('preflight does not check a net10 selection against the net11 graph', async () => {
            const relational = 'Microsoft.EntityFrameworkCore.Relational';
            const identity = 'Microsoft.AspNetCore.Identity.EntityFrameworkCore';
            stubProjectParsing(() => scanProjectFixture('App', projectPath, [
                [relational, [conditionRow('net10.0', '10.0.15', ['net10.0'])]],
                [identity, [conditionRow('net11.0', '11.0.1', ['net11.0'])]],
            ], ['net10.0', 'net11.0']));
            writeAssetsFixture(workspaceDir, efCoreFixture('11.0.1'));
            stubNuGetCatalog({
                [relational]: { '10.0.15': {}, '10.0.16': {} },
                [identity]: { '11.0.1': { 'net11.0': [{ package: relational, versionRange: '[11.0.1, )' }] } },
            });

            const api = createHostAPI();
            const result = await api.checkBatchUpdateAsync({
                Updates: [{
                    PackageId: relational,
                    Version: '10.0.16',
                    ProjectPaths: [projectPath],
                    CpmCondition: "$(TargetFramework.StartsWith('net10.0'))",
                    Scope: 'group',
                }],
                Transactional: true,
            });

            assert.ok(result.ok, result.ok ? '' : result.error);
            assert.deepStrictEqual(result.value.Conflicts, []);
            assert.deepStrictEqual(
                coreCallsTo('computeRequirementClosure').map((params) => params.tfms),
                [['net10.0']]
            );
        });

        test('preflight checks each condition row of the selection against its own frameworks', async () => {
            const relational = 'Microsoft.EntityFrameworkCore.Relational';
            const identity = 'Microsoft.AspNetCore.Identity.EntityFrameworkCore';
            stubProjectParsing(() => scanProjectFixture('App', projectPath, [
                [relational, [
                    conditionRow('net10.0', '10.0.15', ['net10.0']),
                    conditionRow('net11.0', '11.0.1', ['net11.0']),
                ]],
                [identity, [conditionRow('net11.0', '11.0.1', ['net11.0'])]],
            ], ['net10.0', 'net11.0']));
            writeAssetsFixture(workspaceDir, efCoreFixture('11.0.1'));
            stubNuGetCatalog({
                [relational]: { '10.0.15': {}, '10.0.16': {}, '11.0.1': {}, '11.0.2': {} },
                [identity]: { '11.0.1': { 'net11.0': [{ package: relational, versionRange: '[11.0.1, )' }] } },
            });

            const api = createHostAPI();
            const result = await api.checkBatchUpdateAsync({
                Updates: [
                    {
                        PackageId: relational,
                        Version: '10.0.16',
                        ProjectPaths: [projectPath],
                        CpmCondition: "$(TargetFramework.StartsWith('net10.0'))",
                        Scope: 'group',
                    },
                    {
                        PackageId: relational,
                        Version: '11.0.2',
                        ProjectPaths: [projectPath],
                        CpmCondition: "$(TargetFramework.StartsWith('net11.0'))",
                        Scope: 'group',
                    },
                ],
                Transactional: true,
            });

            assert.ok(result.ok, result.ok ? '' : result.error);
            assert.deepStrictEqual(result.value.Conflicts, []);
            const closures = coreCallsTo('computeRequirementClosure');
            assert.deepStrictEqual(closures.map((params) => params.tfms), [['net10.0'], ['net11.0']]);
            assert.deepStrictEqual(
                closures.map((params) => params.selected),
                [
                    [{ id: relational, version: '10.0.16' }],
                    [{ id: relational, version: '11.0.2' }],
                ]
            );
        });

        test('still blocked: preflight rejects a net10 selection that a net10 parent pins', async () => {
            const di = 'Microsoft.Extensions.DependencyInjection';
            const hosting = 'Microsoft.Extensions.Hosting';
            stubProjectParsing(() => scanProjectFixture('App', projectPath, [
                [di, [conditionRow('net10.0', '10.0.15', ['net10.0'])]],
            ], ['net10.0']));
            writeAssetsFixture(workspaceDir, {
                targets: {
                    'net10.0': [
                        { id: di, version: '10.0.15' },
                        { id: hosting, version: '10.0.15', dependencies: { [di]: '[10.0.15]' } },
                    ],
                },
                direct: { 'net10.0': [di] },
            });
            stubNuGetCatalog({
                [di]: { '10.0.15': {}, '10.0.16': {} },
                [hosting]: { '10.0.15': { 'net10.0': [{ package: di, versionRange: '[10.0.15]' }] } },
            });

            const api = createHostAPI();
            const result = await api.checkBatchUpdateAsync({
                Updates: [{
                    PackageId: di,
                    Version: '10.0.16',
                    ProjectPaths: [projectPath],
                    CpmCondition: "$(TargetFramework.StartsWith('net10.0'))",
                    Scope: 'group',
                }],
                Transactional: true,
            });

            assert.ok(result.ok, result.ok ? '' : result.error);
            const conflict = result.value.Conflicts.find(
                (entry) => entry.BlockedByPackageId.toLowerCase() === hosting.toLowerCase()
            );
            assert.ok(conflict, 'Hosting 10.0.15 pins DependencyInjection to 10.0.15');
            assert.strictEqual(conflict!.RequiredRange, '[10.0.15]');
        });

        test('a netstandard2.0 library row stays blocked by a net10 consumer that pins it exactly', async () => {
            const pkg = 'Pkg.Lib';
            const parent = 'Pkg.Pinning';
            const libPath = addSiblingProject('Lib');
            resolveProjects([
                scanProjectFixture('App', projectPath, [], ['net10.0']),
                scanProjectFixture('Lib', libPath, [
                    [pkg, [conditionRow('netstandard2.0', '1.0.0', ['netstandard2.0'])]],
                ], ['netstandard2.0']),
            ]);
            writeAssetsFixture(path.dirname(libPath), {
                targets: { 'netstandard2.0': [{ id: pkg, version: '1.0.0' }] },
                direct: { 'netstandard2.0': [pkg] },
            });
            // The consumer builds for net10.0 and reaches Pkg.Lib through the project reference.
            writeAssetsFixture(workspaceDir, {
                targets: {
                    'net10.0': [
                        { id: 'Lib', version: '1.0.0', type: 'project', dependencies: { [pkg]: '1.0.0' } },
                        { id: pkg, version: '1.0.0' },
                        { id: parent, version: '1.0.0', dependencies: { [pkg]: '[1.0.0]' } },
                    ],
                },
            });
            stubNuGetCatalog({
                [pkg]: { '1.0.0': {}, '1.1.0': {} },
                [parent]: { '1.0.0': { 'net10.0': [{ package: pkg, versionRange: '[1.0.0]' }] } },
            });

            const result = await scanOutdatedAsync();

            assert.ok(result.ok, result.ok ? '' : result.error);
            assert.strictEqual(result.value.Packages.some((entry) => entry.Id === pkg), false, 'no unsafe version may be offered');
            const blocked = (result.value.BlockedPackages ?? []).find((entry) => entry.Id === pkg);
            assert.ok(blocked, 'the net10 consumer keeps Pkg.Lib at 1.0.0');
            assert.ok(blocked!.BlockedBy?.some((entry) => entry.PackageId === parent && entry.Range === '[1.0.0]'));
        });

        test('preflight checks an all-framework update against each framework\'s own resolution', async () => {
            const shared = 'Pkg.Shared';
            const leaf = 'Pkg.Leaf';
            stubProjectParsing(() => scanProjectFixture('App', projectPath, [], ['net10.0', 'net11.0']));
            writeAssetsFixture(workspaceDir, {
                targets: {
                    'net10.0': [{ id: shared, version: '10.0.15' }, { id: leaf, version: '10.0.15' }],
                    'net11.0': [{ id: shared, version: '11.0.0' }, { id: leaf, version: '11.0.1' }],
                },
                direct: { 'net10.0': [shared, leaf], 'net11.0': [shared, leaf] },
            });

            const api = createHostAPI();
            const result = await api.checkBatchUpdateAsync({
                Updates: [{
                    PackageId: shared,
                    Version: '11.0.1',
                    ProjectPaths: [projectPath],
                    Scope: 'unconditional',
                }],
                Transactional: true,
            });

            assert.ok(result.ok, result.ok ? '' : result.error);
            const closures = coreCallsTo('computeRequirementClosure').map((params) => ({
                tfms: params.tfms,
                leaf: (params.effective as Record<string, string>)[leaf.toLowerCase()],
            }));
            assert.deepStrictEqual(closures, [
                { tfms: ['net10.0'], leaf: '10.0.15' },
                { tfms: ['net11.0'], leaf: '11.0.1' },
            ], 'the net11 dependency group is judged against the net11 leaf, not the net10 one');
        });

        test('preflight does not hold back an update whose blocker is updated in the same framework', async () => {
            const pinned = 'Pkg.Pinned';
            const pinner = 'Pkg.Pinner';
            stubProjectParsing(() => scanProjectFixture('App', projectPath, [
                [pinned, [
                    conditionRow('net10.0', '10.0.15', ['net10.0']),
                    conditionRow('net11.0', '11.0.1', ['net11.0']),
                ]],
                [pinner, [{ ...sharedRow('10.0.15'), Tfms: ['net10.0', 'net11.0'] }]],
            ], ['net10.0', 'net11.0']));
            writeAssetsFixture(workspaceDir, {
                targets: {
                    'net10.0': [
                        { id: pinned, version: '10.0.15' },
                        { id: pinner, version: '10.0.15', dependencies: { [pinned]: '[10.0.15]' } },
                    ],
                    'net11.0': [
                        { id: pinned, version: '11.0.1' },
                        { id: pinner, version: '11.0.1', dependencies: { [pinned]: '[11.0.1, )' } },
                    ],
                },
                direct: { 'net10.0': [pinned, pinner], 'net11.0': [pinned, pinner] },
            });
            stubNuGetCatalog({
                [pinned]: { '10.0.15': {}, '10.0.16': {}, '11.0.1': {} },
                [pinner]: {
                    '10.0.15': { 'net10.0': [{ package: pinned, versionRange: '[10.0.15]' }] },
                    '10.0.16': {},
                    '11.0.1': { 'net11.0': [{ package: pinned, versionRange: '[11.0.1, )' }] },
                },
            });

            const api = createHostAPI();
            const result = await api.checkBatchUpdateAsync({
                Updates: [
                    {
                        PackageId: pinned,
                        Version: '10.0.16',
                        ProjectPaths: [projectPath],
                        CpmCondition: "$(TargetFramework.StartsWith('net10.0'))",
                        Scope: 'group',
                    },
                    {
                        PackageId: pinner,
                        Version: '10.0.16',
                        ProjectPaths: [projectPath],
                        Scope: 'unconditional',
                    },
                ],
                Transactional: true,
            });

            assert.ok(result.ok, result.ok ? '' : result.error);
            assert.deepStrictEqual(
                result.value.Conflicts,
                [],
                'Pkg.Pinner is updated in the same framework, so its old pin no longer holds Pkg.Pinned'
            );
        });

        test('an unconditional update is judged only by the frameworks its shared line covers', async () => {
            const pkg = 'Pkg.Shared';
            stubProjectParsing(() => scanProjectFixture('App', projectPath, [
                [pkg, [
                    { ...sharedRow('10.0.15'), Tfms: ['net10.0'] },
                    conditionRow('net11.0', '11.0.0', ['net11.0']),
                ]],
            ], ['net10.0', 'net11.0']));
            writeAssetsFixture(workspaceDir, {
                targets: {
                    'net10.0': [{ id: pkg, version: '10.0.15' }],
                    'net11.0': [{ id: pkg, version: '11.0.0' }],
                },
                direct: { 'net10.0': [pkg], 'net11.0': [pkg] },
            });

            const api = createHostAPI();
            const result = await api.checkBatchUpdateAsync({
                Updates: [{
                    PackageId: pkg,
                    Version: '10.0.16',
                    ProjectPaths: [projectPath],
                    Scope: 'unconditional',
                }],
                Transactional: true,
            });

            assert.ok(result.ok, result.ok ? '' : result.error);
            assert.deepStrictEqual(
                coreCallsTo('computeRequirementClosure').map((params) => params.tfms),
                [['net10.0']],
                'the shared line covers net10.0 only; net11.0 has its own line'
            );
        });
    });

    // ----------------------------------------------------------------
    // Cleanup missing definitions
    // ----------------------------------------------------------------
    suite('Cleanup missing definitions', () => {
        let workspaceDir: string;

        /** Wires findFiles so discovery sees the given projects and props files. */
        function stubWorkspaceFiles(projectFiles: string[], propsFiles: string[]): void {
            const toUris = (paths: string[]): vscode.Uri[] => paths.map((fsPath) => ({ fsPath }) as vscode.Uri);
            sandbox.stub(vscode.workspace, 'findFiles').callsFake(async (pattern: vscode.GlobPattern) => {
                const glob = String(pattern);
                if (glob.includes('Directory.Packages.props')) return toUris(propsFiles);
                if (glob.includes('csproj')) return toUris(projectFiles);
                return [];
            });
        }

        function stubSettings(): void {
            sandbox.stub(vscode.workspace, 'getConfiguration').returns({
                get: () => undefined,
            } as unknown as vscode.WorkspaceConfiguration);
        }

        function cpmProject(
            projectPath: string,
            packages: Array<{ Id: string; Version: string; IsPinned?: boolean; VersionSource?: 'project' | 'central' | 'override' }>
        ): Project {
            return {
                Name: path.basename(projectPath, '.csproj'),
                Path: projectPath,
                CpmEnabled: true,
                Packages: packages.map((pkg) => ({
                    Id: pkg.Id,
                    Version: pkg.Version,
                    IsPinned: pkg.IsPinned ?? false,
                    VersionSource: pkg.VersionSource ?? 'project',
                })),
            } as Project;
        }

        setup(() => {
            workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'host-missing-'));
        });

        teardown(() => {
            fs.rmSync(workspaceDir, { recursive: true, force: true });
        });

        test('reports a package used only by a non-CPM project as nonCpmOnly', async () => {
            const propsFile = path.join(workspaceDir, 'Directory.Packages.props');
            const projectPath = path.join(workspaceDir, 'App.csproj');
            stubSettings();
            stubWorkspaceFiles([projectPath], [propsFile]);
            stubProjectParsing(() => ({
                Name: 'App',
                Path: projectPath,
                CpmEnabled: false,
                Packages: [{ Id: 'Pkg.Loose', Version: '1.0.0', IsPinned: false, VersionSource: 'project' }],
            } as Project));
            sandbox.stub(CpmReader, 'FindCpmFilePathAsync').resolves(propsFile);
            sandbox.stub(CpmReader, 'ParseCpmFileAsync').resolves(cpmMap({}));

            const api = createHostAPI();
            const result = await api.getCleanupReportAsync({});

            assert.ok(result.ok, result.ok ? '' : result.error);
            assert.strictEqual(result.value.Missing.length, 1);
            const entry = result.value.Missing[0]!;
            assert.strictEqual(entry.Id, 'Pkg.Loose');
            assert.strictEqual(entry.Reason, 'nonCpmOnly');
            assert.strictEqual(entry.Actionable, false);
            assert.deepStrictEqual(entry.PropsFiles, []);
            assert.deepStrictEqual(entry.Projects, [projectPath]);
            assert.deepStrictEqual(result.value.Used, ['Pkg.Loose']);
        });

        test('keeps a mixed CPM + non-CPM package actionable and lists both projects', async () => {
            const propsFile = path.join(workspaceDir, 'Directory.Packages.props');
            const cpmPath = path.join(workspaceDir, 'Cpm.csproj');
            const loosePath = path.join(workspaceDir, 'Loose.csproj');
            fs.writeFileSync(
                cpmPath,
                '<Project Sdk="Microsoft.NET.Sdk"><ItemGroup><PackageReference Include="Pkg.Shared" Version="4.0.0" /></ItemGroup></Project>'
            );
            stubSettings();
            stubWorkspaceFiles([cpmPath, loosePath], [propsFile]);
            stubProjectParsing((projectPath) => {
                if (projectPath === cpmPath) return cpmProject(cpmPath, [{ Id: 'Pkg.Shared', Version: '4.0.0' }]);
                return {
                    Name: 'Loose',
                    Path: loosePath,
                    CpmEnabled: false,
                    Packages: [{ Id: 'Pkg.Shared', Version: '1.0.0', IsPinned: false, VersionSource: 'project' }],
                } as Project;
            });
            sandbox.stub(CpmReader, 'FindCpmFilePathAsync').resolves(propsFile);
            sandbox.stub(CpmReader, 'ParseCpmFileAsync').resolves(cpmMap({}));

            const api = createHostAPI();
            const result = await api.getCleanupReportAsync({});

            assert.ok(result.ok, result.ok ? '' : result.error);
            const entry = result.value.Missing.find((candidate) => candidate.Id === 'Pkg.Shared')!;
            assert.strictEqual(entry.Actionable, true);
            // Only the CPM project's version decides the definition; the non-CPM version is ignored.
            assert.strictEqual(entry.Version, '4.0.0');
            assert.deepStrictEqual([...entry.Projects].sort(), [cpmPath, loosePath].sort());
            assert.deepStrictEqual(entry.PropsFiles, [propsFile]);
        });

        test('resolves the version from project.assets.json when the reference has none', async () => {
            const propsFile = path.join(workspaceDir, 'Directory.Packages.props');
            const projectPath = path.join(workspaceDir, 'App.csproj');
            fs.mkdirSync(path.join(workspaceDir, 'obj'), { recursive: true });
            fs.writeFileSync(
                path.join(workspaceDir, 'obj', 'project.assets.json'),
                JSON.stringify({
                    libraries: { 'Pkg.Missing/3.0.0': { type: 'package' } },
                    targets: { 'net10.0': { 'Pkg.Missing/3.0.0': {} } },
                })
            );

            fs.writeFileSync(
                projectPath,
                '<Project Sdk="Microsoft.NET.Sdk"><ItemGroup><PackageReference Include="Pkg.Missing" /></ItemGroup></Project>'
            );

            stubSettings();
            stubWorkspaceFiles([projectPath], [propsFile]);
            stubProjectParsing(() => cpmProject(projectPath, [{ Id: 'Pkg.Missing', Version: '' }]));
            sandbox.stub(CpmReader, 'FindCpmFilePathAsync').resolves(propsFile);
            sandbox.stub(CpmReader, 'ParseCpmFileAsync').resolves(cpmMap({}));

            const api = createHostAPI();
            const result = await api.getCleanupReportAsync({});

            assert.ok(result.ok, result.ok ? '' : result.error);
            assert.strictEqual(result.value.Missing.length, 1);
            const entry = result.value.Missing[0]!;
            assert.strictEqual(entry.Id, 'Pkg.Missing');
            assert.strictEqual(entry.Version, '3.0.0');
            assert.strictEqual(entry.Actionable, true);
        });

        test('reports noVersion and multipleVersions with the right reason', async () => {
            const propsFile = path.join(workspaceDir, 'Directory.Packages.props');
            const projectA = path.join(workspaceDir, 'A.csproj');
            const projectB = path.join(workspaceDir, 'B.csproj');
            const projectC = path.join(workspaceDir, 'C.csproj');

            stubSettings();
            stubWorkspaceFiles([projectA, projectB, projectC], [propsFile]);
            stubProjectParsing((projectPath) => {
                if (projectPath === projectA) return cpmProject(projectA, [{ Id: 'Pkg.Diverge', Version: '1.0.0' }]);
                if (projectPath === projectB) return cpmProject(projectB, [{ Id: 'Pkg.Diverge', Version: '2.0.0' }]);
                return cpmProject(projectC, [{ Id: 'Pkg.NoVersion', Version: '' }]);
            });
            sandbox.stub(CpmReader, 'FindCpmFilePathAsync').resolves(propsFile);
            sandbox.stub(CpmReader, 'ParseCpmFileAsync').resolves(cpmMap({}));

            const api = createHostAPI();
            const result = await api.getCleanupReportAsync({});

            assert.ok(result.ok, result.ok ? '' : result.error);
            const diverge = result.value.Missing.find((entry) => entry.Id === 'Pkg.Diverge');
            const noVersion = result.value.Missing.find((entry) => entry.Id === 'Pkg.NoVersion');
            assert.strictEqual(diverge?.Reason, 'multipleVersions');
            assert.strictEqual(diverge?.Actionable, false);
            assert.strictEqual(diverge?.Version, '');
            assert.strictEqual(noVersion?.Reason, 'noVersion');
            assert.strictEqual(noVersion?.Actionable, false);
        });

        test('reports noVersion when any CPM project using the package has no resolvable version', async () => {
            const propsFile = path.join(workspaceDir, 'Directory.Packages.props');
            const projectA = path.join(workspaceDir, 'A.csproj');
            const projectB = path.join(workspaceDir, 'B.csproj');
            fs.writeFileSync(
                projectA,
                '<Project Sdk="Microsoft.NET.Sdk"><ItemGroup><PackageReference Include="Pkg.Mixed" Version="1.0.0" /></ItemGroup></Project>'
            );
            fs.writeFileSync(
                projectB,
                '<Project Sdk="Microsoft.NET.Sdk"><ItemGroup><PackageReference Include="Pkg.Mixed" /></ItemGroup></Project>'
            );

            stubSettings();
            stubWorkspaceFiles([projectA, projectB], [propsFile]);
            stubProjectParsing((projectPath) => {
                if (projectPath === projectA) return cpmProject(projectA, [{ Id: 'Pkg.Mixed', Version: '1.0.0' }]);
                return cpmProject(projectB, [{ Id: 'Pkg.Mixed', Version: '' }]);
            });
            sandbox.stub(CpmReader, 'FindCpmFilePathAsync').resolves(propsFile);
            sandbox.stub(CpmReader, 'ParseCpmFileAsync').resolves(cpmMap({}));

            const api = createHostAPI();
            const result = await api.getCleanupReportAsync({});

            assert.ok(result.ok, result.ok ? '' : result.error);
            const entry = result.value.Missing.find((candidate) => candidate.Id === 'Pkg.Mixed')!;
            // One project resolves a version, the other does not: centralising the single known
            // version would silently pin the wrong version for the project without one.
            assert.strictEqual(entry.Actionable, false);
            assert.strictEqual(entry.Reason, 'noVersion');
        });

        test('groups every CPM project under one governing props file', async () => {
            const propsFile = path.join(workspaceDir, 'Directory.Packages.props');
            const projectA = path.join(workspaceDir, 'A.csproj');
            const projectB = path.join(workspaceDir, 'B.csproj');

            const reference = '<Project Sdk="Microsoft.NET.Sdk"><ItemGroup><PackageReference Include="Pkg.Shared" Version="4.0.0" /></ItemGroup></Project>';
            fs.writeFileSync(projectA, reference);
            fs.writeFileSync(projectB, reference);

            stubSettings();
            stubWorkspaceFiles([projectA, projectB], [propsFile]);
            stubProjectParsing((projectPath) =>
                cpmProject(projectPath, [{ Id: 'Pkg.Shared', Version: '4.0.0' }])
            );
            sandbox.stub(CpmReader, 'FindCpmFilePathAsync').resolves(propsFile);
            sandbox.stub(CpmReader, 'ParseCpmFileAsync').resolves(cpmMap({}));

            const api = createHostAPI();
            const result = await api.getCleanupReportAsync({});

            assert.ok(result.ok, result.ok ? '' : result.error);
            const entry = result.value.Missing.find((candidate) => candidate.Id === 'Pkg.Shared')!;
            assert.deepStrictEqual(entry.PropsFiles, [propsFile]);
            assert.deepStrictEqual([...entry.Projects].sort(), [projectA, projectB].sort());
            assert.strictEqual(entry.Actionable, true);
        });

        test('reports unreadableProject when the project file cannot be read', async () => {
            const propsFile = path.join(workspaceDir, 'Directory.Packages.props');
            // The csproj is declared in the workspace but never written, so the safety check
            // cannot read it and the row must not be actionable.
            const projectPath = path.join(workspaceDir, 'Missing.csproj');

            stubSettings();
            stubWorkspaceFiles([projectPath], [propsFile]);
            stubProjectParsing(() => cpmProject(projectPath, [{ Id: 'Pkg.Unreadable', Version: '1.0.0' }]));
            sandbox.stub(CpmReader, 'FindCpmFilePathAsync').resolves(propsFile);
            sandbox.stub(CpmReader, 'ParseCpmFileAsync').resolves(cpmMap({}));

            const api = createHostAPI();
            const result = await api.getCleanupReportAsync({});

            assert.ok(result.ok, result.ok ? '' : result.error);
            const entry = result.value.Missing.find((candidate) => candidate.Id === 'Pkg.Unreadable')!;
            assert.strictEqual(entry.Actionable, false);
            assert.strictEqual(entry.Reason, 'unreadableProject');
        });

        test('adds the definition, backs up, restores and invalidates the snapshot', async () => {
            const propsFile = path.join(workspaceDir, 'Directory.Packages.props');
            const projectPath = path.join(workspaceDir, 'App.csproj');
            const propsContent = '<Project>\n  <ItemGroup>\n  </ItemGroup>\n</Project>\n';
            const projectContent = '<Project Sdk="Microsoft.NET.Sdk"><ItemGroup><PackageReference Include="Pkg.Missing" Version="2.0.0" /></ItemGroup></Project>';
            fs.writeFileSync(propsFile, propsContent);
            fs.writeFileSync(projectPath, projectContent);
            sandbox.stub(vscode.workspace, 'workspaceFolders').value([{ uri: { fsPath: workspaceDir } }]);

            stubSettings();
            stubWorkspaceFiles([projectPath], [propsFile]);
            stubProjectParsing(() => cpmProject(projectPath, [{ Id: 'Pkg.Missing', Version: '2.0.0' }]));
            sandbox.stub(CpmReader, 'FindCpmFilePathAsync').resolves(propsFile);
            sandbox.stub(CpmReader, 'ParseCpmFileAsync').resolves(cpmMap({}));
            const restoreStub = sandbox.stub(TaskExecutorDefault, 'ExecuteCommandAsync').resolves();
            const invalidate = sandbox.spy(workspaceSnapshot, 'invalidate');

            const api = createHostAPI();
            const started = await api.startAddMissingDefinitionsAsync({});
            assert.ok(started.ok, started.ok ? '' : started.error);
            const status = await waitForJobAsync(api, started.value.JobId);

            assert.ok(status.ok);
            assert.strictEqual(status.value.Kind, 'addMissingDefinitions');
            assert.strictEqual(status.value.State, 'completed');
            if (status.value.Kind !== 'addMissingDefinitions') return;

            const response = status.value.Response!;
            assert.deepStrictEqual(response.Added, [{ Id: 'Pkg.Missing', Version: '2.0.0', PropsFile: propsFile }]);
            // The props file and the .csproj whose inline version is stripped are both backed up.
            assert.strictEqual(response.Backups.length, 2);
            assert.ok(response.Backups[0]!.startsWith(propsFile + '.backup.'));
            assert.ok(response.Backups[1]!.startsWith(projectPath + '.backup.'));

            assert.match(fs.readFileSync(propsFile, 'utf8'), /<PackageVersion Include="Pkg\.Missing" Version="2\.0\.0" \/>/);
            assert.strictEqual(
                fs.readFileSync(projectPath, 'utf8'),
                '<Project Sdk="Microsoft.NET.Sdk"><ItemGroup><PackageReference Include="Pkg.Missing" /></ItemGroup></Project>'
            );
            assert.ok(restoreStub.called, 'the affected projects are restored');
            assert.ok(invalidate.called, 'the snapshot is invalidated after the mutation');
        });

        test('rolls back every file when the restore fails', async () => {
            const propsFile = path.join(workspaceDir, 'Directory.Packages.props');
            const projectPath = path.join(workspaceDir, 'App.csproj');
            const propsContent = '<Project>\n  <ItemGroup>\n  </ItemGroup>\n</Project>\n';
            const projectContent = '<Project Sdk="Microsoft.NET.Sdk"><ItemGroup><PackageReference Include="Pkg.Missing" Version="2.0.0" /></ItemGroup></Project>';
            fs.writeFileSync(propsFile, propsContent);
            fs.writeFileSync(projectPath, projectContent);
            sandbox.stub(vscode.workspace, 'workspaceFolders').value([{ uri: { fsPath: workspaceDir } }]);

            stubSettings();
            stubWorkspaceFiles([projectPath], [propsFile]);
            stubProjectParsing(() => cpmProject(projectPath, [{ Id: 'Pkg.Missing', Version: '2.0.0' }]));
            sandbox.stub(CpmReader, 'FindCpmFilePathAsync').resolves(propsFile);
            sandbox.stub(CpmReader, 'ParseCpmFileAsync').resolves(cpmMap({}));
            sandbox.stub(TaskExecutorDefault, 'ExecuteCommandAsync').rejects(
                new DotnetError('dotnet exited with code 1', 'error NU1101: unable to find package')
            );

            const api = createHostAPI();
            const started = await api.startAddMissingDefinitionsAsync({});
            assert.ok(started.ok, started.ok ? '' : started.error);
            const status = await waitForJobAsync(api, started.value.JobId);

            assert.ok(status.ok);
            assert.strictEqual(status.value.State, 'failed');
            // Every file is back to its pre-write content.
            assert.strictEqual(fs.readFileSync(propsFile, 'utf8'), propsContent);
            assert.strictEqual(fs.readFileSync(projectPath, 'utf8'), projectContent);
            // The backups stay behind for inspection.
            const backups = fs.readdirSync(workspaceDir).filter((name) => name.includes('.backup.'));
            assert.ok(backups.length >= 1);
        });

        test('re-validates requested ids and skips unknown or non-actionable ones', async () => {
            const propsFile = path.join(workspaceDir, 'Directory.Packages.props');
            const projectPath = path.join(workspaceDir, 'App.csproj');
            fs.writeFileSync(propsFile, '<Project>\n  <ItemGroup>\n  </ItemGroup>\n</Project>\n');
            fs.writeFileSync(projectPath, '<Project Sdk="Microsoft.NET.Sdk"><ItemGroup><PackageReference Include="Pkg.Missing" Version="2.0.0" /><PackageReference Include="Pkg.None" /></ItemGroup></Project>');
            sandbox.stub(vscode.workspace, 'workspaceFolders').value([{ uri: { fsPath: workspaceDir } }]);

            stubSettings();
            stubWorkspaceFiles([projectPath], [propsFile]);
            stubProjectParsing(() =>
                cpmProject(projectPath, [
                    { Id: 'Pkg.Missing', Version: '2.0.0' },
                    { Id: 'Pkg.None', Version: '' },
                ])
            );
            sandbox.stub(CpmReader, 'FindCpmFilePathAsync').resolves(propsFile);
            sandbox.stub(CpmReader, 'ParseCpmFileAsync').resolves(cpmMap({}));
            sandbox.stub(TaskExecutorDefault, 'ExecuteCommandAsync').resolves();

            const api = createHostAPI();
            const started = await api.startAddMissingDefinitionsAsync({
                PackageIds: ['Pkg.Missing', 'Pkg.None', 'Pkg.Absent'],
            });
            assert.ok(started.ok, started.ok ? '' : started.error);
            const status = await waitForJobAsync(api, started.value.JobId);

            assert.ok(status.ok);
            assert.strictEqual(status.value.State, 'completed');
            if (status.value.Kind !== 'addMissingDefinitions') return;
            const response = status.value.Response!;

            assert.deepStrictEqual(response.Added.map((entry) => entry.Id), ['Pkg.Missing']);
            const skipped = new Map(response.Skipped.map((entry) => [entry.Id, entry.Reason] as const));
            assert.strictEqual(skipped.get('Pkg.None'), 'noVersion');
            assert.strictEqual(skipped.get('Pkg.Absent'), 'unknown');
        });
    });
});
