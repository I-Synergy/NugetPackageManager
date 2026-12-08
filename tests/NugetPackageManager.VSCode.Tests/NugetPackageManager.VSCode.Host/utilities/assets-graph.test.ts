import * as assert from 'assert';
import { parseAssetsGraph, selectParentReferences } from '@/host/utilities/assets-graph';

suite('assets graph parent selection', () => {
    const consumerGraph = (targetKey: string, packageVersion: string) => parseAssetsGraph({
        targets: {
            [targetKey]: {
                'Lib/1.0.0': { type: 'project', dependencies: { 'Pkg.Lib': '1.0.0' } },
                [`Pkg.Lib/${packageVersion}`]: { type: 'package' },
                'Parent/1.0.0': { type: 'package', dependencies: { 'Pkg.Lib': '[1.0.0]' } },
            },
        },
    });

    test('a row version equal by value matches a target version written with more parts', () => {
        const refs = selectParentReferences(
            {
                packageId: 'pkg.lib',
                contributions: new Map([['Lib.csproj', { version: '1.0.0', tfms: [] }]]),
            },
            [{ projectPath: 'App.csproj', graph: consumerGraph('net10.0', '1.0.0.0') }]
        );

        assert.deepStrictEqual(refs.map((ref) => ref.parentId), ['parent']);
    });

    test('a consumer on another framework still counts for a row of a different framework', () => {
        const refs = selectParentReferences(
            {
                packageId: 'pkg.lib',
                contributions: new Map([['Lib.csproj', { version: '1.0.0', tfms: ['netstandard2.0'] }]]),
            },
            [{ projectPath: 'App.csproj', graph: consumerGraph('net10.0', '1.0.0') }]
        );

        assert.deepStrictEqual(refs.map((ref) => ref.parentId), ['parent']);
    });
});
