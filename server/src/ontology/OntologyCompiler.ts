import { createHash } from 'node:crypto';

import type {
    DiagnosticPhase,
    DiagnosticSeverity,
    OntologyClass,
    OntologyDiagnostic,
    OntologyIR,
    OntologyModel,
    OntologyProperty,
    PropertyChain,
} from './types.js';

const RDF_TYPE = 'rdf:type';
const OWL_SAME_AS = 'owl:sameAs';
const PROFILE = 'dumate-ontology-stable-ir-v1' as const;

const CLASS_KEYS = new Set(['id', 'label', 'description', 'subClassOf', 'equivalentTo']);
const PROPERTY_KEYS = new Set([
    'id', 'kind', 'label', 'description', 'subPropertyOf', 'equivalentTo', 'domain', 'range',
    'inverseOf', 'symmetric', 'transitive', 'chain',
]);
const UNSUPPORTED_KEYS = new Set([
    'disjoint', 'disjointWith', 'disjointClasses', 'disjointProperties', 'classExpression',
    'classExpressions', 'unionOf', 'intersectionOf', 'complementOf', 'oneOf', 'hasValue',
    'someValuesFrom', 'allValuesFrom', 'cardinality', 'minCardinality', 'maxCardinality',
    'not', 'negation', 'negativePropertyAssertion', 'negativePropertyAssertions',
]);

interface MutableClass extends OntologyClass {
    subClassOf: string[];
    equivalentTo: string[];
}

interface MutableProperty extends OntologyProperty {
    subPropertyOf: string[];
    equivalentTo: string[];
    domain: string[];
    range: string[];
    inverseOf: string[];
}

type JsonObject = Record<string, unknown>;

function isObject(value: unknown): value is JsonObject {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function pointerSegment(value: string): string {
    return value.replace(/~/g, '~0').replace(/\//g, '~1');
}

function compareText(a: string, b: string): number {
    return a < b ? -1 : a > b ? 1 : 0;
}

function uniqueSorted(values: Iterable<string>): string[] {
    return [...new Set(values)].sort(compareText);
}

function validIri(value: string): boolean {
    if (!value || /[\s<>"{}|\\^`]/.test(value)) {
        return false;
    }
    if (value === RDF_TYPE || value === OWL_SAME_AS) {
        return true;
    }
    try {
        const url = new URL(value);
        return Boolean(url.protocol) && /^[A-Za-z][A-Za-z0-9+.-]*:$/.test(url.protocol);
    } catch {
        return false;
    }
}

function stableStringify(value: unknown): string {
    if (value === null || typeof value !== 'object') {
        return JSON.stringify(value);
    }
    if (Array.isArray(value)) {
        return `[${value.map(stableStringify).join(',')}]`;
    }
    const object = value as JsonObject;
    const keys = Object.keys(object).sort((a, b) => compareText(a, b));
    return `{${keys.map((key) => `${JSON.stringify(key)}:${stableStringify(object[key])}`).join(',')}}`;
}

function compareDiagnostics(a: OntologyDiagnostic, b: OntologyDiagnostic): number {
    const fields: Array<keyof OntologyDiagnostic> = [
        'phase', 'code', 'path', 'termIri', 'severity', 'message', 'hint',
    ];
    for (const field of fields) {
        const compared = compareText(a[field], b[field]);
        if (compared !== 0) {
            return compared;
        }
    }
    return 0;
}

/**
 * Compiles the deliberately small ontology JSON profile into deterministic,
 * JSON-serializable inference rules. Invalid models are reported in-band.
 */
export class OntologyCompiler {
    compile(input: unknown): OntologyIR {
        const diagnostics: OntologyDiagnostic[] = [];
        const classes = new Map<string, MutableClass>();
        const properties = new Map<string, MutableProperty>();
        let allowExternalTerms = false;

        const diagnose = (
            code: string,
            severity: DiagnosticSeverity,
            phase: DiagnosticPhase,
            path: string,
            termIri: string,
            message: string,
            hint: string,
        ): void => {
            diagnostics.push({ code, severity, phase, path, termIri, message, hint });
        };

        const validateKeys = (value: JsonObject, allowed: Set<string>, path: string, termIri: string): void => {
            for (const key of Object.keys(value).sort((a, b) => compareText(a, b))) {
                if (allowed.has(key)) {
                    continue;
                }
                const keyPath = `${path}/${pointerSegment(key)}`;
                if (UNSUPPORTED_KEYS.has(key)) {
                    diagnose(
                        'UNSUPPORTED_CONSTRUCT', 'error', 'unsupported', keyPath, termIri,
                        `Construct "${key}" is not supported by ${PROFILE}.`,
                        'Remove the construct or express it with the supported hierarchy and property axioms.',
                    );
                } else {
                    diagnose(
                        'SYNTAX_ERROR', 'error', 'syntax', keyPath, termIri,
                        `Unknown field "${key}".`, 'Use only fields defined by the ontology JSON model.',
                    );
                }
            }
        };

        const readIri = (value: unknown, path: string, termIri = ''): string | undefined => {
            if (typeof value !== 'string') {
                diagnose('SYNTAX_ERROR', 'error', 'syntax', path, termIri, 'Expected an IRI string.', 'Provide an absolute IRI.');
                return undefined;
            }
            if (!validIri(value)) {
                diagnose('INVALID_IRI', 'error', 'syntax', path, value, `Invalid absolute IRI "${value}".`, 'Use an absolute IRI such as https://example.org/Term.');
                return undefined;
            }
            return value;
        };

        const readIriArray = (value: unknown, path: string, termIri: string): string[] => {
            if (value === undefined) {
                return [];
            }
            if (!Array.isArray(value)) {
                diagnose('SYNTAX_ERROR', 'error', 'syntax', path, termIri, 'Expected an array of IRIs.', 'Provide an array of absolute IRI strings.');
                return [];
            }
            const result: string[] = [];
            value.forEach((item, index) => {
                const iri = readIri(item, `${path}/${index}`, termIri);
                if (iri !== undefined) {
                    result.push(iri);
                }
            });
            return uniqueSorted(result);
        };

        const readIriSequence = (value: unknown, path: string, termIri: string): string[] => {
            if (value === undefined) {
                return [];
            }
            if (!Array.isArray(value)) {
                diagnose('SYNTAX_ERROR', 'error', 'syntax', path, termIri, 'Expected an array of IRIs.', 'Provide an array of absolute IRI strings.');
                return [];
            }
            const result: string[] = [];
            value.forEach((item, index) => {
                const iri = readIri(item, `${path}/${index}`, termIri);
                if (iri !== undefined) {
                    result.push(iri);
                }
            });
            return result;
        };

        const readOptionalText = (value: JsonObject, key: 'label' | 'description', path: string, termIri: string): void => {
            if (value[key] !== undefined && typeof value[key] !== 'string') {
                diagnose('SYNTAX_ERROR', 'error', 'syntax', `${path}/${key}`, termIri, `Field "${key}" must be a string.`, 'Provide text or omit the field.');
            }
        };

        if (!isObject(input)) {
            diagnose('SYNTAX_ERROR', 'error', 'syntax', '', '', 'Ontology model must be a JSON object.', 'Provide an object with ontologyId, version, classes and properties.');
        } else {
            const topLevelKeys = new Set(['ontologyId', 'version', 'classes', 'properties', 'options']);
            validateKeys(input, topLevelKeys, '', '');
            if (typeof input.ontologyId !== 'string') {
                diagnose('SYNTAX_ERROR', 'error', 'syntax', '/ontologyId', '', 'ontologyId must be an IRI string.', 'Provide the ontology absolute IRI.');
            } else {
                readIri(input.ontologyId, '/ontologyId');
            }
            if (typeof input.version !== 'string' || input.version.length === 0) {
                diagnose('SYNTAX_ERROR', 'error', 'syntax', '/version', '', 'version must be a non-empty string.', 'Provide a model version string.');
            }

            if (input.options !== undefined) {
                if (!isObject(input.options)) {
                    diagnose('SYNTAX_ERROR', 'error', 'syntax', '/options', '', 'options must be an object.', 'Use options.allowExternalTerms as a boolean.');
                } else {
                    validateKeys(input.options, new Set(['allowExternalTerms']), '/options', '');
                    if (input.options.allowExternalTerms !== undefined && typeof input.options.allowExternalTerms !== 'boolean') {
                        diagnose('SYNTAX_ERROR', 'error', 'syntax', '/options/allowExternalTerms', '', 'allowExternalTerms must be a boolean.', 'Set it to true to permit undeclared external terms.');
                    }
                    allowExternalTerms = input.options.allowExternalTerms === true;
                }
            }

            if (!Array.isArray(input.classes)) {
                diagnose('SYNTAX_ERROR', 'error', 'syntax', '/classes', '', 'classes must be an array.', 'Provide an array, including an empty array when no classes are declared.');
            } else {
                input.classes.forEach((raw, index) => {
                    const path = `/classes/${index}`;
                    if (!isObject(raw)) {
                        diagnose('SYNTAX_ERROR', 'error', 'syntax', path, '', 'Class declaration must be an object.', 'Provide a class with a valid id.');
                        return;
                    }
                    const id = readIri(raw.id, `${path}/id`);
                    validateKeys(raw, CLASS_KEYS, path, id ?? '');
                    if (id === undefined) {
                        return;
                    }
                    if (id === RDF_TYPE || id === OWL_SAME_AS) {
                        diagnose('RESERVED_TERM', 'error', 'semantics', `${path}/id`, id, `Reserved term "${id}" cannot be declared as a class.`, 'Choose a non-reserved class IRI.');
                        return;
                    }
                    if (classes.has(id)) {
                        diagnose('DUPLICATE_DEFINITION', 'error', 'semantics', `${path}/id`, id, `Class "${id}" is defined more than once.`, 'Keep one declaration and merge its axioms.');
                        return;
                    }
                    readOptionalText(raw, 'label', path, id);
                    readOptionalText(raw, 'description', path, id);
                    classes.set(id, {
                        id,
                        subClassOf: readIriArray(raw.subClassOf, `${path}/subClassOf`, id),
                        equivalentTo: readIriArray(raw.equivalentTo, `${path}/equivalentTo`, id),
                    });
                });
            }

            if (!Array.isArray(input.properties)) {
                diagnose('SYNTAX_ERROR', 'error', 'syntax', '/properties', '', 'properties must be an array.', 'Provide an array, including an empty array when no properties are declared.');
            } else {
                input.properties.forEach((raw, index) => {
                    const path = `/properties/${index}`;
                    if (!isObject(raw)) {
                        diagnose('SYNTAX_ERROR', 'error', 'syntax', path, '', 'Property declaration must be an object.', 'Provide an object property with a valid id.');
                        return;
                    }
                    const id = readIri(raw.id, `${path}/id`);
                    validateKeys(raw, PROPERTY_KEYS, path, id ?? '');
                    if (id === undefined) {
                        return;
                    }
                    if (id === RDF_TYPE || id === OWL_SAME_AS) {
                        diagnose('RESERVED_TERM', 'error', 'semantics', `${path}/id`, id, `Reserved term "${id}" cannot be redefined as an ordinary property.`, 'Use the built-in relation directly without declaring it.');
                        return;
                    }
                    if (properties.has(id)) {
                        diagnose('DUPLICATE_DEFINITION', 'error', 'semantics', `${path}/id`, id, `Property "${id}" is defined more than once.`, 'Keep one declaration and merge its axioms.');
                        return;
                    }
                    if (raw.kind !== 'object') {
                        diagnose(
                            'UNSUPPORTED_CONSTRUCT', 'error', 'unsupported', `${path}/kind`, id,
                            'Only object properties are supported.', 'Set kind to "object"; datatype and annotation properties are outside this profile.',
                        );
                    }
                    readOptionalText(raw, 'label', path, id);
                    readOptionalText(raw, 'description', path, id);
                    for (const flag of ['symmetric', 'transitive'] as const) {
                        if (raw[flag] !== undefined && typeof raw[flag] !== 'boolean') {
                            diagnose('SYNTAX_ERROR', 'error', 'syntax', `${path}/${flag}`, id, `${flag} must be a boolean.`, 'Provide a boolean or omit the flag.');
                        }
                    }
                    const chain = readIriSequence(raw.chain, `${path}/chain`, id);
                    if (raw.chain !== undefined && (!Array.isArray(raw.chain) || chain.length < 2)) {
                        diagnose('INVALID_CHAIN', 'error', 'semantics', `${path}/chain`, id, 'A property chain must contain at least two properties.', 'Remove the chain or provide two or more valid property IRIs in inference order.');
                    }
                    properties.set(id, {
                        id,
                        kind: 'object',
                        subPropertyOf: readIriArray(raw.subPropertyOf, `${path}/subPropertyOf`, id),
                        equivalentTo: readIriArray(raw.equivalentTo, `${path}/equivalentTo`, id),
                        domain: readIriArray(raw.domain, `${path}/domain`, id),
                        range: readIriArray(raw.range, `${path}/range`, id),
                        inverseOf: readIriArray(raw.inverseOf, `${path}/inverseOf`, id),
                        symmetric: raw.symmetric === true,
                        transitive: raw.transitive === true,
                        ...(raw.chain === undefined ? {} : { chain }),
                    });
                });
            }
        }

        for (const [id] of classes) {
            if (properties.has(id)) {
                diagnose('ROLE_MIXING', 'error', 'semantics', '/properties', id, `Term "${id}" is declared as both a class and a property.`, 'Use distinct IRIs for classes and properties.');
            }
        }

        const classIds = new Set(classes.keys());
        const propertyIds = new Set(properties.keys());
        const knownProperty = (id: string): boolean => propertyIds.has(id) || id === OWL_SAME_AS;
        const checkReference = (
            id: string,
            expected: 'class' | 'property',
            source: string,
            path: string,
        ): void => {
            if (id === RDF_TYPE) {
                diagnose('RESERVED_TERM', 'error', 'semantics', path, id, 'rdf:type cannot be used as an ordinary hierarchy or property term.', 'Use a declared class or object property instead.');
                return;
            }
            const known = expected === 'class' ? classIds.has(id) : knownProperty(id);
            const wrongRole = expected === 'class' ? propertyIds.has(id) : classIds.has(id);
            if (wrongRole) {
                diagnose('ROLE_MIXING', 'error', 'semantics', path, source, `Expected a ${expected}, but "${id}" is declared with another role.`, `Reference a declared ${expected} IRI.`);
            } else if (!known && !allowExternalTerms) {
                diagnose('UNKNOWN_REFERENCE', 'warning', 'references', path, id, `Reference to undeclared ${expected} "${id}".`, 'Declare the term or set options.allowExternalTerms to true.');
            }
        };

        for (const [id, declaration] of classes) {
            declaration.subClassOf.forEach((target) => checkReference(target, 'class', id, `/classes/${pointerSegment(id)}/subClassOf`));
            declaration.equivalentTo.forEach((target) => checkReference(target, 'class', id, `/classes/${pointerSegment(id)}/equivalentTo`));
        }
        for (const [id, declaration] of properties) {
            declaration.subPropertyOf.forEach((target) => checkReference(target, 'property', id, `/properties/${pointerSegment(id)}/subPropertyOf`));
            declaration.equivalentTo.forEach((target) => checkReference(target, 'property', id, `/properties/${pointerSegment(id)}/equivalentTo`));
            declaration.domain.forEach((target) => checkReference(target, 'class', id, `/properties/${pointerSegment(id)}/domain`));
            declaration.range.forEach((target) => checkReference(target, 'class', id, `/properties/${pointerSegment(id)}/range`));
            declaration.inverseOf.forEach((target) => checkReference(target, 'property', id, `/properties/${pointerSegment(id)}/inverseOf`));
            declaration.chain?.forEach((target) => checkReference(target, 'property', id, `/properties/${pointerSegment(id)}/chain`));
        }

        const classGraph = new Map<string, Set<string>>();
        for (const [id, declaration] of classes) {
            const targets = classGraph.get(id) ?? new Set<string>();
            declaration.subClassOf.forEach((target) => targets.add(target));
            for (const equivalent of declaration.equivalentTo) {
                targets.add(equivalent);
                if (!classGraph.has(equivalent)) {
                    classGraph.set(equivalent, new Set());
                }
                classGraph.get(equivalent)?.add(id);
            }
            classGraph.set(id, targets);
        }
        const propertyGraph = new Map<string, Set<string>>();
        for (const [id, declaration] of properties) {
            const targets = propertyGraph.get(id) ?? new Set<string>();
            declaration.subPropertyOf.forEach((target) => targets.add(target));
            for (const equivalent of declaration.equivalentTo) {
                targets.add(equivalent);
                if (!propertyGraph.has(equivalent)) {
                    propertyGraph.set(equivalent, new Set());
                }
                propertyGraph.get(equivalent)?.add(id);
            }
            propertyGraph.set(id, targets);
        }

        const reportCycles = (graph: Map<string, Set<string>>, kind: 'class' | 'property'): void => {
            let index = 0;
            const indices = new Map<string, number>();
            const lowLinks = new Map<string, number>();
            const stack: string[] = [];
            const onStack = new Set<string>();
            const visit = (node: string): void => {
                indices.set(node, index);
                lowLinks.set(node, index);
                index += 1;
                stack.push(node);
                onStack.add(node);
                for (const next of [...(graph.get(node) ?? [])].sort((a, b) => compareText(a, b))) {
                    if (!graph.has(next)) {
                        continue;
                    }
                    if (!indices.has(next)) {
                        visit(next);
                        lowLinks.set(node, Math.min(lowLinks.get(node) ?? 0, lowLinks.get(next) ?? 0));
                    } else if (onStack.has(next)) {
                        lowLinks.set(node, Math.min(lowLinks.get(node) ?? 0, indices.get(next) ?? 0));
                    }
                }
                if (lowLinks.get(node) !== indices.get(node)) {
                    return;
                }
                const component: string[] = [];
                let member: string | undefined;
                do {
                    member = stack.pop();
                    if (member !== undefined) {
                        component.push(member);
                        onStack.delete(member);
                    }
                } while (member !== undefined && member !== node);
                if (component.length > 1 || (component.length === 1 && graph.get(component[0])?.has(component[0]))) {
                    component.sort((a, b) => compareText(a, b));
                    diagnose(
                        'HIERARCHY_CYCLE', 'info', 'semantics', kind === 'class' ? '/classes' : '/properties', component[0],
                        `Cyclic ${kind} hierarchy: ${component.join(' -> ')}.`, 'Cycles are accepted; inspect the equivalent or inheritance axioms if this was unintended.',
                    );
                }
            };
            for (const node of [...graph.keys()].sort((a, b) => compareText(a, b))) {
                if (!indices.has(node)) {
                    visit(node);
                }
            }
        };
        reportCycles(classGraph, 'class');
        reportCycles(propertyGraph, 'property');

        const ancestors = (graph: Map<string, Set<string>>): Record<string, string[]> => {
            const result: Record<string, string[]> = {};
            for (const start of [...graph.keys()].sort((a, b) => compareText(a, b))) {
                const reached = new Set<string>();
                const pending = [...(graph.get(start) ?? [])];
                while (pending.length > 0) {
                    const current = pending.pop() as string;
                    if (reached.has(current)) {
                        continue;
                    }
                    reached.add(current);
                    pending.push(...(graph.get(current) ?? []));
                }
                reached.delete(start);
                result[start] = [...reached].sort((a, b) => compareText(a, b));
            }
            return Object.fromEntries(Object.entries(result).sort(([a], [b]) => compareText(a, b)));
        };
        const classAncestors = ancestors(classGraph);
        const propertyAncestors = ancestors(propertyGraph);
        const subClassRules = Object.entries(classAncestors).flatMap(([subClass, supers]) =>
            supers.map((superClass) => ({ subClass, superClass })));
        const subPropertyRules = Object.entries(propertyAncestors).flatMap(([subProperty, supers]) =>
            supers.map((superProperty) => ({ subProperty, superProperty })));
        const domainRules = [...properties.values()].flatMap((property) =>
            property.domain.map((domain) => ({ property: property.id, class: domain })))
            .sort((a, b) => compareText(a.property, b.property) || compareText(a.class, b.class));
        const rangeRules = [...properties.values()].flatMap((property) =>
            property.range.map((range) => ({ property: property.id, class: range })))
            .sort((a, b) => compareText(a.property, b.property) || compareText(a.class, b.class));
        const inversePairs = new Set<string>();
        for (const property of properties.values()) {
            for (const inverse of property.inverseOf) {
                inversePairs.add(JSON.stringify([property.id, inverse]));
                inversePairs.add(JSON.stringify([inverse, property.id]));
            }
        }
        const inverseRules = [...inversePairs].map((pair) => {
            const [property, inverseProperty] = JSON.parse(pair) as [string, string];
            return { property, inverseProperty };
        }).sort((a, b) => compareText(a.property, b.property) || compareText(a.inverseProperty, b.inverseProperty));
        const symmetricProperties = uniqueSorted([
            OWL_SAME_AS,
            ...[...properties.values()].filter((property) => property.symmetric).map((property) => property.id),
        ]);
        const transitiveProperties = uniqueSorted([
            OWL_SAME_AS,
            ...[...properties.values()].filter((property) => property.transitive).map((property) => property.id),
        ]);
        const chains: PropertyChain[] = [...properties.values()]
            .filter((property) => (property.chain?.length ?? 0) >= 2)
            .map((property) => ({ property: property.id, chain: [...(property.chain as string[])] }))
            .sort((a, b) => compareText(a.property, b.property));

        diagnostics.sort(compareDiagnostics);
        const semanticIR = {
            classes: [...classIds].sort((a, b) => compareText(a, b)),
            properties: [...propertyIds].sort((a, b) => compareText(a, b)),
            classAncestors,
            subClassRules,
            propertyAncestors,
            subPropertyRules,
            domainRules,
            rangeRules,
            inverseRules,
            symmetricProperties,
            transitiveProperties,
            chains,
        };
        return {
            ...semanticIR,
            diagnostics,
            contentHash: createHash('sha256').update(stableStringify(semanticIR), 'utf8').digest('hex'),
            profile: PROFILE,
            capabilities: {
                classHierarchy: true,
                propertyHierarchy: true,
                equivalence: true,
                domainsAndRanges: true,
                inverseProperties: true,
                symmetricProperties: true,
                transitiveProperties: true,
                propertyChains: true,
                sameAs: true,
                externalTerms: allowExternalTerms,
                disjointness: false,
                classExpressions: false,
                negation: false,
            },
        };
    }
}

export function compileOntology(input: OntologyModel | unknown): OntologyIR {
    return new OntologyCompiler().compile(input);
}
