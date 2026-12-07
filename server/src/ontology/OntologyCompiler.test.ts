import { describe, expect, it } from 'vitest';

import { compileOntology, OntologyCompiler } from './OntologyCompiler.js';
import type { OntologyModel } from './types.js';

const iri = (name: string): string => `https://example.org/${name}`;
const model = (
    classes: OntologyModel['classes'] = [],
    properties: OntologyModel['properties'] = [],
    options?: OntologyModel['options'],
): OntologyModel => ({
    ontologyId: iri('ontology'),
    version: '1.0.0',
    classes,
    properties,
    ...(options ? { options } : {}),
});
const codes = (input: unknown): string[] => compileOntology(input).diagnostics.map((item) => item.code);

describe('OntologyCompiler', () => {
    it('computes multi-parent and transitive class ancestors', () => {
        const result = compileOntology(model([
            { id: iri('RootA') },
            { id: iri('RootB') },
            { id: iri('Parent'), subClassOf: [iri('RootA'), iri('RootB')] },
            { id: iri('Child'), subClassOf: [iri('Parent')] },
        ]));

        expect(result.classAncestors[iri('Parent')]).toEqual([iri('RootA'), iri('RootB')]);
        expect(result.classAncestors[iri('Child')]).toEqual([iri('Parent'), iri('RootA'), iri('RootB')]);
        expect(result.subClassRules).toHaveLength(5);
        expect(result.diagnostics).toEqual([]);
    });

    it('computes equivalent class relations in both directions and through inheritance', () => {
        const result = compileOntology(model([
            { id: iri('Base') },
            { id: iri('A'), subClassOf: [iri('Base')], equivalentTo: [iri('B')] },
            { id: iri('B') },
        ]));

        expect(result.classAncestors[iri('A')]).toEqual([iri('B'), iri('Base')]);
        expect(result.classAncestors[iri('B')]).toEqual([iri('A'), iri('Base')]);
        expect(result.subClassRules).toContainEqual({ subClass: iri('B'), superClass: iri('A') });
        expect(result.subClassRules).toContainEqual({ subClass: iri('A'), superClass: iri('B') });
    });

    it('computes property inheritance, equivalence, domains, ranges and bidirectional inverses', () => {
        const result = compileOntology(model(
            [{ id: iri('Agent') }, { id: iri('Document') }],
            [
                { id: iri('relation'), kind: 'object' },
                { id: iri('owns'), kind: 'object', subPropertyOf: [iri('relation')], equivalentTo: [iri('controls')] },
                {
                    id: iri('controls'), kind: 'object', domain: [iri('Agent')], range: [iri('Document')],
                    inverseOf: [iri('controlledBy')], symmetric: true, transitive: true,
                },
                { id: iri('controlledBy'), kind: 'object' },
            ],
        ));

        expect(result.propertyAncestors[iri('owns')]).toEqual([iri('controls'), iri('relation')]);
        expect(result.propertyAncestors[iri('controls')]).toContain(iri('owns'));
        expect(result.domainRules).toEqual([{ property: iri('controls'), class: iri('Agent') }]);
        expect(result.rangeRules).toEqual([{ property: iri('controls'), class: iri('Document') }]);
        expect(result.inverseRules).toEqual([
            { property: iri('controlledBy'), inverseProperty: iri('controls') },
            { property: iri('controls'), inverseProperty: iri('controlledBy') },
        ]);
        expect(result.symmetricProperties).toEqual([iri('controls'), 'owl:sameAs']);
        expect(result.transitiveProperties).toEqual([iri('controls'), 'owl:sameAs']);
    });

    it('warns about every unknown reference and can explicitly allow external terms', () => {
        const input = model(
            [{ id: iri('A'), subClassOf: [iri('MissingClass')] }],
            [{ id: iri('p'), kind: 'object', range: [iri('MissingRange')], subPropertyOf: [iri('missingProperty')] }],
        );
        const result = compileOntology(input);

        expect(codes(input)).toEqual(['UNKNOWN_REFERENCE', 'UNKNOWN_REFERENCE', 'UNKNOWN_REFERENCE']);
        expect(result.diagnostics.every((item) => item.severity === 'warning')).toBe(true);
        expect(codes({ ...input, options: { allowExternalTerms: true } })).toEqual([]);
        expect(result.capabilities.externalTerms).toBe(false);
    });

    it('rejects class/property role mixing in declarations and references', () => {
        const input = model(
            [{ id: iri('A') }, { id: iri('shared') }],
            [
                { id: iri('shared'), kind: 'object' },
                { id: iri('p'), kind: 'object', domain: [iri('p')], subPropertyOf: [iri('A')] },
            ],
        );

        expect(codes(input)).toEqual(['ROLE_MIXING', 'ROLE_MIXING', 'ROLE_MIXING']);
    });

    it('reports hierarchy cycles as info rather than errors', () => {
        const input = model(
            [{ id: iri('A'), subClassOf: [iri('B')] }, { id: iri('B'), subClassOf: [iri('A')] }],
            [
                { id: iri('p'), kind: 'object', subPropertyOf: [iri('q')] },
                { id: iri('q'), kind: 'object', subPropertyOf: [iri('p')] },
            ],
        );
        const result = compileOntology(input);

        expect(result.diagnostics.map((item) => item.code)).toEqual(['HIERARCHY_CYCLE', 'HIERARCHY_CYCLE']);
        expect(result.diagnostics.every((item) => item.severity === 'info')).toBe(true);
        expect(result.classAncestors[iri('A')]).toEqual([iri('B')]);
        expect(result.propertyAncestors[iri('p')]).toEqual([iri('q')]);
    });

    it('compiles valid chains and rejects chains shorter than two properties', () => {
        const valid = compileOntology(model([], [
            { id: iri('a'), kind: 'object' },
            { id: iri('b'), kind: 'object' },
            { id: iri('grandparent'), kind: 'object', chain: [iri('b'), iri('a')] },
        ]));
        const invalid = compileOntology(model([], [
            { id: iri('a'), kind: 'object' },
            { id: iri('bad'), kind: 'object', chain: [iri('a')] },
        ]));

        expect(valid.chains).toEqual([{ property: iri('grandparent'), chain: [iri('b'), iri('a')] }]);
        expect(invalid.chains).toEqual([]);
        expect(codes(model([], [{ id: iri('bad'), kind: 'object', chain: [iri('a')] }]))).toContain('INVALID_CHAIN');
    });

    it('treats owl:sameAs as built in but rejects reserved property redefinitions', () => {
        const valid = compileOntology(model([], [
            { id: iri('p'), kind: 'object', subPropertyOf: ['owl:sameAs'], inverseOf: ['owl:sameAs'] },
        ]));
        const invalid = model([], [
            { id: 'rdf:type', kind: 'object' },
            { id: 'owl:sameAs', kind: 'object' },
        ]);

        expect(valid.diagnostics).toEqual([]);
        expect(valid.symmetricProperties).toContain('owl:sameAs');
        expect(valid.transitiveProperties).toContain('owl:sameAs');
        expect(codes(invalid)).toEqual(['RESERVED_TERM', 'RESERVED_TERM']);
    });

    it('deduplicates repeated axioms and produces order-independent stable hashes', () => {
        const first = model(
            [{ id: iri('B') }, { id: iri('A'), subClassOf: [iri('B'), iri('B')] }],
            [{ id: iri('p'), kind: 'object', domain: [iri('B'), iri('B')], inverseOf: [iri('q')] }, { id: iri('q'), kind: 'object' }],
        );
        const reordered = model(
            [{ id: iri('A'), subClassOf: [iri('B')] }, { id: iri('B') }],
            [{ id: iri('q'), kind: 'object' }, { id: iri('p'), kind: 'object', domain: [iri('B')], inverseOf: [iri('q'), iri('q')] }],
        );
        const firstResult = compileOntology(first);
        const secondResult = compileOntology(reordered);

        expect(firstResult).toEqual(secondResult);
        expect(firstResult.contentHash).toMatch(/^[a-f0-9]{64}$/);
        expect(firstResult.domainRules).toHaveLength(1);
        expect(firstResult.inverseRules).toHaveLength(2);
        expect(compileOntology(first).contentHash).toBe(firstResult.contentHash);
    });

    it('returns stable IR and diagnostics for invalid input without throwing', () => {
        const result = new OntologyCompiler().compile({ classes: 'bad', properties: null });

        expect(result.classes).toEqual([]);
        expect(result.properties).toEqual([]);
        expect(result.contentHash).toMatch(/^[a-f0-9]{64}$/);
        expect(result.diagnostics.length).toBeGreaterThanOrEqual(4);
        expect(result.diagnostics.every((item) =>
            item.code && item.severity && item.phase && item.path !== undefined &&
            item.termIri !== undefined && item.message && item.hint)).toBe(true);
        expect(codes(null)).toEqual(['SYNTAX_ERROR']);
    });

    it('reports invalid IRIs and duplicate definitions', () => {
        const input = model([
            { id: 'not an iri' },
            { id: iri('A') },
            { id: iri('A') },
        ]);

        expect(codes(input)).toEqual(['DUPLICATE_DEFINITION', 'INVALID_IRI']);
    });

    it('rejects disjointness, class expressions, negation and non-object properties', () => {
        const input = {
            ...model([{ id: iri('A') }]),
            disjointClasses: [[iri('A')]],
            classes: [{ id: iri('A'), unionOf: [iri('B')], negation: true }],
            properties: [{ id: iri('p'), kind: 'datatype' }],
        };

        expect(codes(input)).toEqual([
            'UNSUPPORTED_CONSTRUCT', 'UNSUPPORTED_CONSTRUCT', 'UNSUPPORTED_CONSTRUCT', 'UNSUPPORTED_CONSTRUCT',
        ]);
        expect(compileOntology(input).capabilities).toMatchObject({
            disjointness: false,
            classExpressions: false,
            negation: false,
        });
    });

    it('sorts diagnostics deterministically', () => {
        const input = model([
            { id: iri('Z'), subClassOf: [iri('unknownZ')] },
            { id: iri('A'), subClassOf: [iri('unknownA')] },
        ]);
        const first = compileOntology(input);
        const second = compileOntology({ ...input, classes: [...input.classes].reverse() });

        expect(first.diagnostics).toEqual(second.diagnostics);
        expect(first.diagnostics.map((item) => item.path)).toEqual([
            '/classes/https:~1~1example.org~1A/subClassOf',
            '/classes/https:~1~1example.org~1Z/subClassOf',
        ]);
    });
});
