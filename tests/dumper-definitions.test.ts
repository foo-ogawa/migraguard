import { describe, expect, it } from 'vitest';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { withoutInitialDrops } from '../src/executor.js';
import { comparableSchema, normalizeMysqlSchema, normalizeSchema } from '../src/dumper.js';

const FUNCTION = `CREATE FUNCTION public.f() RETURNS void
    LANGUAGE sql
    AS $_$
UPDATE t
SET a = 1
-- the owner's row
WHERE id = 1;
$_$;`;

describe('normalizing a pg_dump', () => {
  const dump = (body: string) => `--
-- PostgreSQL database dump
--
\\restrict abc

SET check_function_bodies = false;
SELECT pg_catalog.set_config('search_path', '', false);

--
-- Name: f(); it's a function
--

${body}

SET default_tablespace = '';

COMMENT ON TABLE public.t IS 'first
SET second
-- third';

\\unrestrict abc
`;

  it('keeps the lines of bodies and strings, and drops the settings and comments around them', () => {
    expect(normalizeSchema(dump(FUNCTION))).toBe(`${FUNCTION}

COMMENT ON TABLE public.t IS 'first
SET second
-- third';
`);
  });

  it('shows a difference inside a body', () => {
    expect(normalizeSchema(dump(FUNCTION))).not.toBe(normalizeSchema(dump(FUNCTION.replace('a = 1', 'a = 999'))));
  });

  it('gives the schema.sql that earlier versions wrote for a dump without such lines', async () => {
    const saved = await readFile(join(import.meta.dirname, '../examples/social-app/db/schema.sql'), 'utf-8');
    const raw = `--\n-- PostgreSQL database dump\n--\n\nSET statement_timeout = 0;\n\n${
      saved.replace(/^CREATE TABLE/gm, "--\n-- Name: x; Type: TABLE\n--\n\nSET default_table_access_method = heap;\n\nCREATE TABLE")}\n\n--\n-- done\n--\n`;
    expect(normalizeSchema(raw)).toBe(saved);
  });
});

// Taken from mysqldump 8.0.46 --no-data --skip-comments.
const MYSQL_TABLE = `/*!40101 SET @OLD_CHARACTER_SET_CLIENT=@@CHARACTER_SET_CLIENT */;
/*!40014 SET @OLD_FOREIGN_KEY_CHECKS=@@FOREIGN_KEY_CHECKS, FOREIGN_KEY_CHECKS=0 */;
DROP TABLE IF EXISTS \`t\`;
/*!50503 SET character_set_client = utf8mb4 */;
CREATE TABLE \`t\` (
  \`id\` int NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
/*!40101 SET character_set_client = @saved_cs_client */;
`;
const MYSQL_TRIGGER = `/*!50003 SET sql_mode              = 'STRICT_TRANS_TABLES' */ ;
DELIMITER ;;
/*!50003 CREATE*/ /*!50017 DEFINER=\`dev\`@\`%\`*/ /*!50003 TRIGGER \`trg\` BEFORE INSERT ON \`t\` FOR EACH ROW BEGIN
SET NEW.id = 1;
END */;;
DELIMITER ;
/*!50003 SET sql_mode              = @saved_sql_mode */ ;
`;
const MYSQL_VIEW = `SET @saved_cs_client     = @@character_set_client;
/*!50001 CREATE VIEW \`v\` AS SELECT 
 1 AS \`id\`*/;
SET character_set_client = @saved_cs_client;
/*!50001 DROP VIEW IF EXISTS \`v\`*/;
/*!50001 CREATE ALGORITHM=UNDEFINED */
/*!50013 DEFINER=\`dev\`@\`%\` SQL SECURITY DEFINER */
/*!50001 VIEW \`v\` AS select \`t\`.\`id\` AS \`id\` from \`t\` */;
`;

describe('comparing schemas', () => {
  it('ignores the counter of a MySQL table, and only that', () => {
    const table = (options: string) => `CREATE TABLE \`t\` (\n  \`id\` int NOT NULL AUTO_INCREMENT\n) ENGINE=InnoDB${options} DEFAULT CHARSET=utf8mb4;\n`;
    expect(comparableSchema(table(' AUTO_INCREMENT=5'), 'mysql')).toBe(table(''));
    expect(comparableSchema(table(' AUTO_INCREMENT=5'), 'mysql')).toContain('NOT NULL AUTO_INCREMENT\n');
  });
});

describe('normalizing a mysqldump', () => {
  it('drops the session settings of a table, as earlier versions did', () => {
    expect(normalizeMysqlSchema(MYSQL_TABLE, true)).toBe(`DROP TABLE IF EXISTS \`t\`;
CREATE TABLE \`t\` (
  \`id\` int NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
`);
  });

  it('keeps triggers and views, without their definer unless owners are wanted', () => {
    const schema = normalizeMysqlSchema(MYSQL_TRIGGER + MYSQL_VIEW, true);
    expect(schema).toBe(`DELIMITER ;;
/*!50003 CREATE*/ /*!50003 TRIGGER \`trg\` BEFORE INSERT ON \`t\` FOR EACH ROW BEGIN
SET NEW.id = 1;
END */;;
DELIMITER ;
/*!50001 CREATE VIEW \`v\` AS SELECT 
 1 AS \`id\`*/;
/*!50001 DROP VIEW IF EXISTS \`v\`*/;
/*!50001 CREATE ALGORITHM=UNDEFINED */
/*!50013 SQL SECURITY DEFINER */
/*!50001 VIEW \`v\` AS select \`t\`.\`id\` AS \`id\` from \`t\` */;
`);
    expect(normalizeMysqlSchema(MYSQL_TRIGGER + MYSQL_VIEW, false).match(/DEFINER=`dev`@`%`/g)).toHaveLength(2);
  });
});

describe('the drops of a schema.sql that is restored', () => {
  it.each([
    'DROP TABLE IF EXISTS `users`;',
    'DROP TABLE IF EXISTS users;',
    'DROP TABLE IF EXISTS "users";',
    'DROP TABLE IF EXISTS `app`.`users`;',
    'DROP TABLE users;',
    '  drop table if exists users ; -- recreate',
    'DROP TABLE IF EXISTS `users`; /* recreate */',
    '/*!40000 DROP TABLE IF EXISTS `users`*/;',
    'DROP VIEW IF EXISTS users;',
    'DROP TABLE IF EXISTS posts, users;',
    'DROP TABLE IF EXISTS\n  `users`\n;',
  ])('are left out: %s', (drop) => {
    const restored = withoutInitialDrops(`${drop}\nCREATE TABLE users (id INT);\n`);
    expect(restored).not.toMatch(/drop/i);
    expect(restored).toContain('\nCREATE TABLE users (id INT);\n');
  });

  it('keeps the drop of the placeholder of a view, and the body of a trigger', () => {
    const schema = normalizeMysqlSchema(MYSQL_TRIGGER + MYSQL_VIEW, true);
    const full = schema.replace('/*!50001 CREATE VIEW', 'DROP TABLE IF EXISTS `v`;\n/*!50001 DROP VIEW IF EXISTS `v`*/;\n/*!50001 CREATE VIEW');
    expect(withoutInitialDrops(full)).toBe(schema.replace('/*!50001 CREATE VIEW', '\n\n/*!50001 CREATE VIEW'));
    const body = 'DELIMITER ;;\nCREATE PROCEDURE p() BEGIN\nDROP TABLE IF EXISTS work;\nEND;;\nDELIMITER ;\n';
    expect(withoutInitialDrops(body)).toBe(body);
  });
});
