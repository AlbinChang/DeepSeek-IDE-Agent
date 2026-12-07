import { randomUUID } from 'node:crypto';
import type { DuckDBConnection } from '@duckdb/node-api';

import type { OntologyIR } from '../ontology/types.js';

/** The compiler currently exposes CompiledOntology under the OntologyIR name. */
export type CompiledOntology = OntologyIR;

export const OWL_SAME_AS = 'http://www.w3.org/2002/07/owl#sameAs';

export type OntologyReasonerErrorCode =
    | 'INVALID_ARGUMENT'
    | 'ITERATION_LIMIT_EXCEEDED'
    | 'TYPE_BUDGET_EXCEEDED'
    | 'TRIPLE_BUDGET_EXCEEDED'
    | 'ELAPSED_TIME_EXCEEDED'
    | 'ABORTED';

export class OntologyReasonerError extends Error {
    public readonly code: OntologyReasonerErrorCode;

    constructor(code: OntologyReasonerErrorCode, message: string) {
        super(message);
        this.name = 'OntologyReasonerError';
        this.code = code;
    }
}

export interface OntologyReasonerOptions {
    buildId: string;
    ontology: CompiledOntology;
    maxIterations?: number;
    maxTotalTypes?: number;
    maxTotalTriples?: number;
    maxElapsedMs?: number;
    signal?: AbortSignal;
}

export interface OntologyReasonerRound {
    iteration: number;
    types: number;
    triples: number;
    elapsedMs: number;
}

export interface OntologyReasonerStats {
    buildId: string;
    base: { types: number; triples: number };
    derived: { types: number; triples: number };
    total: { types: number; triples: number };
    baseTypes: number;
    baseTriples: number;
    derivedTypes: number;
    derivedTriples: number;
    totalTypes: number;
    totalTriples: number;
    iterations: number;
    rounds: OntologyReasonerRound[];
    elapsedMs: number;
}

type SqlParam = string | number | boolean | null;

interface Budget {
    maxIterations: number;
    maxTotalTypes: number;
    maxTotalTriples: number;
    maxElapsedMs: number;
}

const DEFAULT_BUDGET: Budget = {
    maxIterations: 100,
    maxTotalTypes: 5_000_000,
    maxTotalTriples: 5_000_000,
    maxElapsedMs: 60_000,
};

/**
 * DuckDB-native joint semi-naive materialization.
 *
 * All facts, rule joins, de-duplication and anti-joins stay in DuckDB. JavaScript
 * only supplies the small compiled rule sets, controls rounds and reads counts.
 * owl:sameAs reflexivity is logical, but sameAs(x,x) rows are deliberately not
 * physically materialized; propagation rules treat the absent self-edge as the
 * identity case. The caller owns kg_reason_types / kg_reason_triples.
 */
export class OntologyReasoner {
    private readonly connection: DuckDBConnection;
    private readonly prefix = `kg_reason_${randomUUID().replace(/-/g, '')}`;
    private readonly tableNames = [
        'all_t', 'delta_t', 'next_t', 'all_e', 'delta_e', 'next_e',
        'class_rules', 'property_rules', 'domain_rules', 'range_rules',
        'inverse_rules', 'symmetric_rules', 'transitive_rules',
    ];

    constructor(connection: DuckDBConnection) {
        this.connection = connection;
    }

    public async materialize(options: OntologyReasonerOptions): Promise<OntologyReasonerStats> {
        const started = Date.now();
        const buildId = this.requireBuildId(options.buildId);
        const budget = this.normalizeBudget(options);
        const signal = options.signal;
        let totalTypes = 0;
        let totalTriples = 0;

        try {
            this.checkControl(started, budget, signal);
            await this.createSchema(started, budget, signal);
            await this.loadRules(options.ontology, started, budget, signal);
            await this.initializeFacts(started, budget, signal);
            totalTypes = await this.count(this.table('all_t'), started, budget, signal);
            totalTriples = await this.count(this.table('all_e'), started, budget, signal);
            this.checkTotalBudget(totalTypes, totalTriples, budget);
            const baseTypes = totalTypes;
            const baseTriples = totalTriples;
            const rounds: OntologyReasonerRound[] = [];

            while (true) {
                this.checkControl(started, budget, signal);
                const roundStarted = Date.now();
                await this.deriveNextTypes(started, budget, signal);
                await this.deriveNextTriples(options.ontology, started, budget, signal);
                const nextTypes = await this.count(this.table('next_t'), started, budget, signal);
                const nextTriples = await this.count(this.table('next_e'), started, budget, signal);
                if (nextTypes === 0 && nextTriples === 0) break;
                if (rounds.length >= budget.maxIterations) {
                    throw new OntologyReasonerError(
                        'ITERATION_LIMIT_EXCEEDED',
                        `Ontology materialization exceeded ${budget.maxIterations} iterations.`,
                    );
                }
                this.checkTotalBudget(
                    totalTypes + nextTypes,
                    totalTriples + nextTriples,
                    budget,
                );

                await this.run(
                    `INSERT INTO ${this.table('all_t')}
                     SELECT node_id, type, is_inferred, rule_id FROM ${this.table('next_t')}`,
                    [], started, budget, signal,
                );
                await this.run(
                    `INSERT INTO ${this.table('all_e')}
                     SELECT src, dst, type, is_inferred, rule_id FROM ${this.table('next_e')}`,
                    [], started, budget, signal,
                );
                await this.run(
                    `DROP TABLE ${this.table('delta_t')}`,
                    [], started, budget, signal,
                );
                await this.run(
                    `ALTER TABLE ${this.table('next_t')} RENAME TO ${this.table('delta_t')}`,
                    [], started, budget, signal,
                );
                await this.run(
                    `DROP TABLE ${this.table('delta_e')}`,
                    [], started, budget, signal,
                );
                await this.run(
                    `ALTER TABLE ${this.table('next_e')} RENAME TO ${this.table('delta_e')}`,
                    [], started, budget, signal,
                );
                totalTypes += nextTypes;
                totalTriples += nextTriples;
                rounds.push({
                    iteration: rounds.length + 1,
                    types: nextTypes,
                    triples: nextTriples,
                    elapsedMs: Date.now() - roundStarted,
                });
            }

            // No output table is touched until a complete fixed point exists.
            await this.publish(buildId, started, budget, signal);
            const derivedTypes = totalTypes - baseTypes;
            const derivedTriples = totalTriples - baseTriples;
            return {
                buildId,
                base: { types: baseTypes, triples: baseTriples },
                derived: { types: derivedTypes, triples: derivedTriples },
                total: { types: totalTypes, triples: totalTriples },
                baseTypes,
                baseTriples,
                derivedTypes,
                derivedTriples,
                totalTypes,
                totalTriples,
                iterations: rounds.length,
                rounds,
                elapsedMs: Date.now() - started,
            };
        } finally {
            // Use raw statements so cleanup still runs after abort/interrupt.
            for (const name of [...this.tableNames].reverse()) {
                await this.connection.run(`DROP TABLE IF EXISTS ${this.table(name)}`)
                    .catch(() => undefined);
            }
        }
    }

    /** Alias suitable for worker operation dispatch. */
    public async reason(options: OntologyReasonerOptions): Promise<OntologyReasonerStats> {
        return this.materialize(options);
    }

    private table(name: string): string {
        return `${this.prefix}_${name}`;
    }

    private requireBuildId(value: string): string {
        if (typeof value !== 'string' || value.length === 0) {
            throw new OntologyReasonerError('INVALID_ARGUMENT', 'buildId must be a non-empty string.');
        }
        return value;
    }

    private normalizeBudget(options: OntologyReasonerOptions): Budget {
        const result = { ...DEFAULT_BUDGET };
        for (const key of Object.keys(result) as (keyof Budget)[]) {
            const value = options[key];
            if (value === undefined) continue;
            if (!Number.isSafeInteger(value) || value < 0) {
                throw new OntologyReasonerError(
                    'INVALID_ARGUMENT',
                    `${key} must be a non-negative safe integer.`,
                );
            }
            result[key] = value;
        }
        return result;
    }

    private checkControl(started: number, budget: Budget, signal?: AbortSignal): void {
        if (signal?.aborted) {
            throw new OntologyReasonerError('ABORTED', 'Ontology materialization was aborted.');
        }
        if (Date.now() - started >= budget.maxElapsedMs) {
            throw new OntologyReasonerError(
                'ELAPSED_TIME_EXCEEDED',
                `Ontology materialization exceeded ${budget.maxElapsedMs}ms.`,
            );
        }
    }

    private checkTotalBudget(types: number, triples: number, budget: Budget): void {
        if (types > budget.maxTotalTypes) {
            throw new OntologyReasonerError(
                'TYPE_BUDGET_EXCEEDED',
                `Ontology materialization requires ${types} types; budget is ${budget.maxTotalTypes}.`,
            );
        }
        if (triples > budget.maxTotalTriples) {
            throw new OntologyReasonerError(
                'TRIPLE_BUDGET_EXCEEDED',
                `Ontology materialization requires ${triples} triples; budget is ${budget.maxTotalTriples}.`,
            );
        }
    }

    private async run(
        sql: string,
        params: SqlParam[],
        started: number,
        budget: Budget,
        signal?: AbortSignal,
    ): Promise<void> {
        await this.execute(() => this.connection.run(sql, params), started, budget, signal);
    }

    private async count(
        table: string,
        started: number,
        budget: Budget,
        signal?: AbortSignal,
    ): Promise<number> {
        const reader = await this.execute(
            () => this.connection.runAndReadAll(`SELECT count(*)::BIGINT AS count FROM ${table}`),
            started,
            budget,
            signal,
        );
        const rows = reader.getRowObjectsJson() as Record<string, unknown>[];
        const count = Number(rows[0]?.count ?? 0);
        if (!Number.isSafeInteger(count)) {
            throw new OntologyReasonerError('INVALID_ARGUMENT', 'Materialized fact count exceeds safe integer range.');
        }
        return count;
    }

    private async execute<T>(
        operation: () => Promise<T>,
        started: number,
        budget: Budget,
        signal?: AbortSignal,
    ): Promise<T> {
        this.checkControl(started, budget, signal);
        const onAbort = (): void => this.connection.interrupt();
        signal?.addEventListener('abort', onAbort, { once: true });
        try {
            const result = await operation();
            this.checkControl(started, budget, signal);
            return result;
        } catch (error) {
            if (signal?.aborted) {
                throw new OntologyReasonerError('ABORTED', 'Ontology materialization was aborted.');
            }
            throw error;
        } finally {
            signal?.removeEventListener('abort', onAbort);
        }
    }

    private async createSchema(started: number, budget: Budget, signal?: AbortSignal): Promise<void> {
        const statements = [
            `CREATE TEMP TABLE ${this.table('all_t')} (
                node_id VARCHAR NOT NULL, type VARCHAR NOT NULL,
                is_inferred BOOLEAN NOT NULL, rule_id VARCHAR
            )`,
            `CREATE TEMP TABLE ${this.table('delta_t')} AS
             SELECT * FROM ${this.table('all_t')} WHERE false`,
            `CREATE TEMP TABLE ${this.table('next_t')} AS
             SELECT * FROM ${this.table('all_t')} WHERE false`,
            `CREATE TEMP TABLE ${this.table('all_e')} (
                src VARCHAR NOT NULL, dst VARCHAR NOT NULL, type VARCHAR NOT NULL,
                is_inferred BOOLEAN NOT NULL, rule_id VARCHAR
            )`,
            `CREATE TEMP TABLE ${this.table('delta_e')} AS
             SELECT * FROM ${this.table('all_e')} WHERE false`,
            `CREATE TEMP TABLE ${this.table('next_e')} AS
             SELECT * FROM ${this.table('all_e')} WHERE false`,
            `CREATE TEMP TABLE ${this.table('class_rules')} (
                sub VARCHAR, super VARCHAR, rule_id VARCHAR
            )`,
            `CREATE TEMP TABLE ${this.table('property_rules')} (
                sub VARCHAR, super VARCHAR, rule_id VARCHAR
            )`,
            `CREATE TEMP TABLE ${this.table('domain_rules')} (
                property VARCHAR, class_id VARCHAR, rule_id VARCHAR
            )`,
            `CREATE TEMP TABLE ${this.table('range_rules')} (
                property VARCHAR, class_id VARCHAR, rule_id VARCHAR
            )`,
            `CREATE TEMP TABLE ${this.table('inverse_rules')} (
                property VARCHAR, inverse VARCHAR, rule_id VARCHAR
            )`,
            `CREATE TEMP TABLE ${this.table('symmetric_rules')} (
                property VARCHAR PRIMARY KEY, rule_id VARCHAR
            )`,
            `CREATE TEMP TABLE ${this.table('transitive_rules')} (
                property VARCHAR PRIMARY KEY, rule_id VARCHAR
            )`,
        ];
        for (const sql of statements) await this.run(sql, [], started, budget, signal);
    }

    private async loadRules(
        ontology: CompiledOntology,
        started: number,
        budget: Budget,
        signal?: AbortSignal,
    ): Promise<void> {
        if (!ontology || typeof ontology !== 'object') {
            throw new OntologyReasonerError('INVALID_ARGUMENT', 'ontology must be a compiled OntologyIR.');
        }
        const load = async (
            table: string,
            columns: string[],
            rows: Record<string, string>[],
        ): Promise<void> => {
            if (!rows.length) return;
            const projection = columns.map((column) =>
                `json_extract_string(value, '$.${column}') AS ${column}`).join(', ');
            await this.run(
                `INSERT INTO ${this.table(table)}
                 SELECT DISTINCT ${projection} FROM json_each(?::JSON)`,
                [JSON.stringify(rows)], started, budget, signal,
            );
        };
        await load('class_rules', ['sub', 'super', 'rule_id'], ontology.subClassRules.map((rule) => ({
            sub: rule.subClass,
            super: rule.superClass,
            rule_id: `subClass:${rule.subClass}->${rule.superClass}`,
        })));
        await load('property_rules', ['sub', 'super', 'rule_id'], ontology.subPropertyRules.map((rule) => ({
            sub: rule.subProperty,
            super: rule.superProperty,
            rule_id: `subProperty:${rule.subProperty}->${rule.superProperty}`,
        })));
        await load('domain_rules', ['property', 'class_id', 'rule_id'], ontology.domainRules.map((rule) => ({
            property: rule.property,
            class_id: rule.class,
            rule_id: `domain:${rule.property}->${rule.class}`,
        })));
        await load('range_rules', ['property', 'class_id', 'rule_id'], ontology.rangeRules.map((rule) => ({
            property: rule.property,
            class_id: rule.class,
            rule_id: `range:${rule.property}->${rule.class}`,
        })));
        await load('inverse_rules', ['property', 'inverse', 'rule_id'], ontology.inverseRules.map((rule) => ({
            property: rule.property,
            inverse: rule.inverseProperty,
            rule_id: `inverse:${rule.property}->${rule.inverseProperty}`,
        })));
        await load('symmetric_rules', ['property', 'rule_id'],
            [...new Set([OWL_SAME_AS, ...ontology.symmetricProperties])].map((property) => ({
                property,
                rule_id: `symmetric:${property}`,
            })));
        await load('transitive_rules', ['property', 'rule_id'],
            [...new Set([OWL_SAME_AS, ...ontology.transitiveProperties])].map((property) => ({
                property,
                rule_id: `transitive:${property}`,
            })));
        for (const chain of ontology.chains) {
            if (!Array.isArray(chain.chain) || chain.chain.length < 2) {
                throw new OntologyReasonerError(
                    'INVALID_ARGUMENT',
                    `Property chain for ${chain.property} must contain at least two properties.`,
                );
            }
        }
    }

    private async initializeFacts(
        started: number,
        budget: Budget,
        signal: AbortSignal | undefined,
    ): Promise<void> {
        await this.run(
            `INSERT INTO ${this.table('all_t')}
             SELECT id, type, false, NULL FROM kg_nodes`,
            [], started, budget, signal,
        );
        await this.run(
            `INSERT INTO ${this.table('all_e')}
             SELECT src, dst, type, false, NULL FROM kg_edges`,
            [], started, budget, signal,
        );
        await this.run(
            `INSERT INTO ${this.table('delta_t')} SELECT * FROM ${this.table('all_t')}`,
            [], started, budget, signal,
        );
        await this.run(
            `INSERT INTO ${this.table('delta_e')} SELECT * FROM ${this.table('all_e')}`,
            [], started, budget, signal,
        );
    }

    private candidateTypeSql(): { sql: string; params: SqlParam[] } {
        const selects: string[] = [];
        const params: SqlParam[] = [];
        const deltaT = this.table('delta_t');
        const deltaE = this.table('delta_e');
        const allE = this.table('all_e');
        selects.push(`SELECT d.node_id, r.super AS type, r.rule_id
                      FROM ${deltaT} d JOIN ${this.table('class_rules')} r ON d.type = r.sub`);
        selects.push(`SELECT d.src AS node_id, r.class_id AS type, r.rule_id
                      FROM ${deltaE} d JOIN ${this.table('domain_rules')} r ON d.type = r.property`);
        selects.push(`SELECT d.dst AS node_id, r.class_id AS type, r.rule_id
                      FROM ${deltaE} d JOIN ${this.table('range_rules')} r ON d.type = r.property`);

        // Both delta sides are required when a new sameAs edge meets an old
        // type, and when a new type meets an old sameAs edge.
        for (const [typeTable, sameTable] of [[deltaT, allE], [this.table('all_t'), deltaE]]) {
            selects.push(`SELECT s.dst AS node_id, t.type, ? AS rule_id
                          FROM ${typeTable} t JOIN ${sameTable} s
                            ON s.type = ? AND s.src = t.node_id`);
            params.push('sameAs:type', OWL_SAME_AS);
            selects.push(`SELECT s.src AS node_id, t.type, ? AS rule_id
                          FROM ${typeTable} t JOIN ${sameTable} s
                            ON s.type = ? AND s.dst = t.node_id`);
            params.push('sameAs:type', OWL_SAME_AS);
        }
        return { sql: selects.join('\nUNION ALL\n'), params };
    }

    private candidateTripleSql(ontology: CompiledOntology): { sql: string; params: SqlParam[] } {
        const selects: string[] = [];
        const params: SqlParam[] = [];
        const allE = this.table('all_e');
        const deltaE = this.table('delta_e');
        selects.push(`SELECT d.src, d.dst, r.super AS type, r.rule_id
                      FROM ${deltaE} d JOIN ${this.table('property_rules')} r ON d.type = r.sub`);
        selects.push(`SELECT d.dst AS src, d.src AS dst, r.inverse AS type, r.rule_id
                      FROM ${deltaE} d JOIN ${this.table('inverse_rules')} r ON d.type = r.property`);
        selects.push(`SELECT d.dst AS src, d.src AS dst, d.type, r.rule_id
                      FROM ${deltaE} d JOIN ${this.table('symmetric_rules')} r ON d.type = r.property`);
        selects.push(`SELECT d.src, e.dst, d.type, r.rule_id
                      FROM ${deltaE} d JOIN ${allE} e ON d.dst = e.src AND d.type = e.type
                      JOIN ${this.table('transitive_rules')} r ON d.type = r.property`);
        selects.push(`SELECT e.src, d.dst, d.type, r.rule_id
                      FROM ${allE} e JOIN ${deltaE} d ON e.dst = d.src AND e.type = d.type
                      JOIN ${this.table('transitive_rules')} r ON d.type = r.property`);

        // Joint sameAs propagation. Filtering sameAs as the propagated ordinary
        // edge avoids redundant identity-only candidates; symmetry/transitivity
        // still compute the complete physical non-reflexive sameAs closure.
        for (const [edgeTable, sameTable] of [[deltaE, allE], [allE, deltaE]]) {
            selects.push(`SELECT s.dst AS src, e.dst, e.type, ? AS rule_id
                          FROM ${edgeTable} e JOIN ${sameTable} s
                            ON s.type = ? AND s.src = e.src
                          WHERE e.type <> ?`);
            params.push('sameAs:subject', OWL_SAME_AS, OWL_SAME_AS);
            selects.push(`SELECT s.src AS src, e.dst, e.type, ? AS rule_id
                          FROM ${edgeTable} e JOIN ${sameTable} s
                            ON s.type = ? AND s.dst = e.src
                          WHERE e.type <> ?`);
            params.push('sameAs:subject', OWL_SAME_AS, OWL_SAME_AS);
            selects.push(`SELECT e.src, s.dst AS dst, e.type, ? AS rule_id
                          FROM ${edgeTable} e JOIN ${sameTable} s
                            ON s.type = ? AND s.src = e.dst
                          WHERE e.type <> ?`);
            params.push('sameAs:object', OWL_SAME_AS, OWL_SAME_AS);
            selects.push(`SELECT e.src, s.src AS dst, e.type, ? AS rule_id
                          FROM ${edgeTable} e JOIN ${sameTable} s
                            ON s.type = ? AND s.dst = e.dst
                          WHERE e.type <> ?`);
            params.push('sameAs:object', OWL_SAME_AS, OWL_SAME_AS);
        }

        // One SQL branch per possible delta position makes every chain truly
        // semi-naive, including chains of arbitrary length >= 2.
        for (const chain of ontology.chains) {
            const ruleId = `chain:${chain.property}`;
            for (let deltaPosition = 0; deltaPosition < chain.chain.length; deltaPosition++) {
                const aliases = chain.chain.map((_, index) => `e${index}`);
                const from = aliases.map((alias, index) =>
                    `${index === 0 ? '' : 'JOIN '}${index === deltaPosition ? deltaE : allE} ${alias}${index === 0 ? '' : ' ON true'}`).join(' ');
                const conditions = aliases.slice(1).map((alias, index) =>
                    `${aliases[index]}.dst = ${alias}.src`);
                const where = [...conditions];
                params.push(chain.property, ruleId);
                where.push(...aliases.map((alias, index) => {
                    params.push(chain.chain[index]);
                    return `${alias}.type = ?`;
                }));
                selects.push(`SELECT e0.src, ${aliases[aliases.length - 1]}.dst, ? AS type, ? AS rule_id
                              FROM ${from} WHERE ${where.join(' AND ')}`);
            }
        }
        return { sql: selects.join('\nUNION ALL\n'), params };
    }

    private async deriveNextTypes(started: number, budget: Budget, signal?: AbortSignal): Promise<void> {
        const candidate = this.candidateTypeSql();
        await this.run(
            `CREATE OR REPLACE TEMP TABLE ${this.table('next_t')} AS
             WITH candidates AS (${candidate.sql})
             SELECT c.node_id, c.type, true AS is_inferred, min(c.rule_id) AS rule_id
             FROM candidates c
             WHERE NOT EXISTS (
                 SELECT 1 FROM ${this.table('all_t')} a
                 WHERE a.node_id = c.node_id AND a.type = c.type
             )
             GROUP BY c.node_id, c.type`,
            candidate.params, started, budget, signal,
        );
    }

    private async deriveNextTriples(
        ontology: CompiledOntology,
        started: number,
        budget: Budget,
        signal?: AbortSignal,
    ): Promise<void> {
        const candidate = this.candidateTripleSql(ontology);
        await this.run(
            `CREATE OR REPLACE TEMP TABLE ${this.table('next_e')} AS
             WITH candidates AS (${candidate.sql})
             SELECT c.src, c.dst, c.type, true AS is_inferred, min(c.rule_id) AS rule_id
             FROM candidates c
             WHERE NOT EXISTS (
                 SELECT 1 FROM ${this.table('all_e')} a
                 WHERE a.src = c.src AND a.dst = c.dst AND a.type = c.type
             )
               AND NOT (c.src = c.dst AND c.type = ?)
             GROUP BY c.src, c.dst, c.type`,
            [...candidate.params, OWL_SAME_AS], started, budget, signal,
        );
    }

    private async publish(
        buildId: string,
        started: number,
        budget: Budget,
        signal?: AbortSignal,
    ): Promise<void> {
        await this.run('BEGIN TRANSACTION', [], started, budget, signal);
        try {
            await this.run('DELETE FROM kg_reason_types WHERE build_id = ?', [buildId], started, budget, signal);
            await this.run('DELETE FROM kg_reason_triples WHERE build_id = ?', [buildId], started, budget, signal);
            await this.run(
                `INSERT INTO kg_reason_types (build_id, node_id, type, is_inferred, rule_id)
                 SELECT ?, node_id, type, is_inferred, rule_id FROM ${this.table('all_t')}`,
                [buildId], started, budget, signal,
            );
            await this.run(
                `INSERT INTO kg_reason_triples (build_id, src, dst, type, is_inferred, rule_id)
                 SELECT ?, src, dst, type, is_inferred, rule_id FROM ${this.table('all_e')}`,
                [buildId], started, budget, signal,
            );
            this.checkControl(started, budget, signal);
            // Once COMMIT starts, report its actual outcome. Treating a late abort
            // as failure after a successful commit would falsely promise old-result
            // preservation even though the transaction had already published.
            await this.connection.run('COMMIT');
        } catch (error) {
            await this.connection.run('ROLLBACK').catch(() => undefined);
            throw error;
        }
    }
}
