import { describe, expect, it } from 'vitest';

import {
    assertConnectionId,
    assertReadOnlySql,
    assertSafeIdentifier,
    buildBoundedSql,
    clampInt,
    normalizeQueryParams,
    sanitizeSqlForPolicy,
    splitSqlStatements,
} from '@/pg/pgSqlGuard.js';

describe('postgres sql guard', () => {
    it('accepts single read-only statements and strips the trailing semicolon', () => {
        expect(assertReadOnlySql('SELECT * FROM app.users LIMIT 5').sql)
            .toBe('SELECT * FROM app.users LIMIT 5');
        expect(assertReadOnlySql('WITH x AS (SELECT 1) SELECT * FROM x;').sql)
            .toBe('WITH x AS (SELECT 1) SELECT * FROM x');
        expect(assertReadOnlySql('  values (1), (2) ').sql).toBe('values (1), (2)');
        expect(assertReadOnlySql('table app.users').sql).toBe('table app.users');
        expect(assertReadOnlySql('EXPLAIN (ANALYZE, BUFFERS) SELECT 1').sql)
            .toContain('EXPLAIN');
    });

    it('rejects multiple statements and comment-only input', () => {
        expect(() => assertReadOnlySql('SELECT 1; SELECT 2')).toThrow(/单条只读 SQL/);
        expect(() => assertReadOnlySql('-- nothing\n')).toThrow(/SQL 为空/);
        expect(() => assertReadOnlySql('')).toThrow(/非空/);
    });

    it('rejects DML, DDL and transaction control', () => {
        for (const sql of [
            'INSERT INTO app.users(name) VALUES (\'x\')',
            'UPDATE app.users SET name = \'x\'',
            'DELETE FROM app.users',
            'DROP TABLE app.users',
            'ALTER TABLE app.users ADD COLUMN x int',
            'CREATE TABLE t (id int)',
            'TRUNCATE app.users',
            'GRANT SELECT ON app.users TO public',
            'SET search_path TO app',
            'BEGIN',
            'COMMIT',
            'CALL app.proc()',
            'COPY app.users TO \'/tmp/x.csv\'',
        ]) {
            expect(() => assertReadOnlySql(sql), sql).toThrow(/只读|禁止/);
        }
    });

    it('rejects data-modifying CTEs and SELECT INTO', () => {
        expect(() => assertReadOnlySql('WITH x AS (DELETE FROM app.users RETURNING *) SELECT * FROM x'))
            .toThrow(/DELETE/);
        expect(() => assertReadOnlySql('WITH x AS (INSERT INTO app.users(name) VALUES (\'a\') RETURNING id) SELECT * FROM x'))
            .toThrow(/INSERT/);
        expect(() => assertReadOnlySql('SELECT * INTO app.copy FROM app.users'))
            .toThrow(/INTO/);
    });

    it('rejects locking clauses', () => {
        expect(() => assertReadOnlySql('SELECT * FROM app.users FOR UPDATE'))
            .toThrow(/加锁子句/);
        expect(() => assertReadOnlySql('SELECT * FROM app.users FOR NO KEY UPDATE'))
            .toThrow(/加锁子句/);
        expect(() => assertReadOnlySql('SELECT * FROM app.users FOR SHARE'))
            .toThrow(/加锁子句/);
    });

    it('rejects functions with side effects', () => {
        for (const sql of [
            'SELECT pg_read_file(\'/etc/passwd\')',
            'SELECT pg_terminate_backend(123)',
            'SELECT lo_import(\'/tmp/x\')',
            'SELECT dblink_exec(\'db\', \'DELETE FROM t\')',
            'SELECT set_config(\'statement_timeout\', \'0\', false)',
            'SELECT nextval(\'seq\')',
            'SELECT query_to_xml(\'select 1\', true, false, \'\')',
            'SELECT "pg_read_file"(\'/etc/passwd\')',
            'SELECT pg_catalog."pg_read_file"(\'/etc/passwd\')',
            'SELECT "public"."lo_import"(\'/tmp/x\')',
        ]) {
            expect(() => assertReadOnlySql(sql), sql).toThrow(/副作用/);
        }
    });

    it('allows quoted identifiers that merely look like keywords', () => {
        expect(() => assertReadOnlySql('SELECT "update", "delete" FROM app.users')).not.toThrow();
        expect(() => assertReadOnlySql('SELECT count(*) AS "select" FROM app.users')).not.toThrow();
    });

    it('ignores keywords hidden in strings, comments and dollar quotes', () => {
        expect(() => assertReadOnlySql("SELECT 'delete from app.users' AS s")).not.toThrow();
        expect(() => assertReadOnlySql('SELECT 1 -- drop table app.users\n')).not.toThrow();
        expect(() => assertReadOnlySql('SELECT $$insert into app.users values (1)$$ AS s')).not.toThrow();
        expect(() => assertReadOnlySql('SELECT $tag$ update app.users $tag$ AS s')).not.toThrow();
    });

    it('sanitizes and splits with dollar quotes', () => {
        expect(sanitizeSqlForPolicy("SELECT 'a;b' -- x;y\nFROM t")).not.toContain('a;b');
        expect(splitSqlStatements("SELECT ';' AS s; SELECT 2")).toHaveLength(2);
        expect(splitSqlStatements('SELECT $$a;b$$ AS s')).toHaveLength(1);
        expect(splitSqlStatements('SELECT 1; -- trailing comment')).toHaveLength(1);
    });

    it('builds bounded SQL with one extra row to detect truncation', () => {
        expect(buildBoundedSql('SELECT * FROM app.users', 200))
            .toContain('LIMIT 201');
        expect(buildBoundedSql('SELECT 1 -- tail comment', 10))
            .toMatch(/SELECT 1 -- tail comment\n\) AS pg_agent_view LIMIT 11/);
    });

    it('clamps budgets', () => {
        expect(clampInt('50', 1, 2000, 200)).toBe(50);
        expect(clampInt(undefined, 1, 2000, 200)).toBe(200);
        expect(clampInt(99999, 1, 2000, 200)).toBe(2000);
    });

    it('normalizes bound parameters', () => {
        expect(normalizeQueryParams(undefined)).toEqual([]);
        expect(normalizeQueryParams(['a', 1, true, null, new Date(0), [1, 2], { k: 'v' }]))
            .toHaveLength(7);
        expect(() => normalizeQueryParams('SELECT 1')).toThrow(/数组/);
        expect(() => normalizeQueryParams([() => 1])).toThrow(/类型不支持/);
        expect(() => normalizeQueryParams([Number.NaN])).toThrow(/有限数字/);
    });

    it('validates identifiers and connection ids', () => {
        expect(assertSafeIdentifier('public', 'schema')).toBe('public');
        expect(() => assertSafeIdentifier('public; drop', 'schema')).toThrow(/合法标识符/);
        expect(assertConnectionId('crm-prod.01')).toBe('crm-prod.01');
        expect(() => assertConnectionId('bad id')).toThrow(/连接 id/);
    });
});
