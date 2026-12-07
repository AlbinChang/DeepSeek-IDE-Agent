export interface OntologyClass {
    id: string;
    label?: string;
    description?: string;
    subClassOf?: string[];
    equivalentTo?: string[];
}

export interface OntologyProperty {
    id: string;
    kind: 'object';
    label?: string;
    description?: string;
    subPropertyOf?: string[];
    equivalentTo?: string[];
    domain?: string[];
    range?: string[];
    inverseOf?: string[];
    symmetric?: boolean;
    transitive?: boolean;
    chain?: string[];
}

export interface OntologyModel {
    ontologyId: string;
    version: string;
    classes: OntologyClass[];
    properties: OntologyProperty[];
    options?: {
        allowExternalTerms?: boolean;
    };
}

export type DiagnosticSeverity = 'error' | 'warning' | 'info';
export type DiagnosticPhase = 'syntax' | 'unsupported' | 'references' | 'semantics';

export interface OntologyDiagnostic {
    code: string;
    severity: DiagnosticSeverity;
    phase: DiagnosticPhase;
    path: string;
    termIri: string;
    message: string;
    hint: string;
}

export interface SubClassRule {
    subClass: string;
    superClass: string;
}

export interface SubPropertyRule {
    subProperty: string;
    superProperty: string;
}

export interface DomainRule {
    property: string;
    class: string;
}

export interface RangeRule {
    property: string;
    class: string;
}

export interface InverseRule {
    property: string;
    inverseProperty: string;
}

export interface PropertyChain {
    property: string;
    chain: string[];
}

export interface OntologyCapabilities {
    classHierarchy: true;
    propertyHierarchy: true;
    equivalence: true;
    domainsAndRanges: true;
    inverseProperties: true;
    symmetricProperties: true;
    transitiveProperties: true;
    propertyChains: true;
    sameAs: true;
    externalTerms: boolean;
    disjointness: false;
    classExpressions: false;
    negation: false;
}

export interface OntologyIR {
    classes: string[];
    properties: string[];
    classAncestors: Record<string, string[]>;
    subClassRules: SubClassRule[];
    propertyAncestors: Record<string, string[]>;
    subPropertyRules: SubPropertyRule[];
    domainRules: DomainRule[];
    rangeRules: RangeRule[];
    inverseRules: InverseRule[];
    symmetricProperties: string[];
    transitiveProperties: string[];
    chains: PropertyChain[];
    diagnostics: OntologyDiagnostic[];
    contentHash: string;
    profile: 'dumate-ontology-stable-ir-v1';
    capabilities: OntologyCapabilities;
}

export type OntologyCompilerInput = OntologyModel | unknown;
