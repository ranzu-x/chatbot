import { spawnSync } from 'child_process';
import fs from 'fs';
import path from 'path';
import zlib from 'zlib';
import crypto from 'crypto';
import dotenv from 'dotenv';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Load .env from chatbot_api/.env
const envPath = path.resolve(__dirname, '../.env');
dotenv.config({ path: envPath });

const dbHost = process.env.DB_HOST || 'localhost';
const dbUser = process.env.DB_USER || 'root';
const dbPassword = process.env.DB_PASSWORD || '';
const dbName = process.env.DB_NAME || 'chatbot_saas';
const dbPort = process.env.DB_PORT || '3306';

// Search possible paths for mysqldump
const candidatePaths = [
  'C:\\Program Files\\MySQL\\MySQL Server 9.4\\bin\\mysqldump.exe',
  'C:\\Program Files\\MySQL\\MySQL Server 8.4\\bin\\mysqldump.exe',
  'C:\\Program Files\\MySQL\\MySQL Server 8.0\\bin\\mysqldump.exe',
  'C:\\Program Files (x86)\\MySQL\\MySQL Server 8.0\\bin\\mysqldump.exe',
  'C:\\xampp\\mysql\\bin\\mysqldump.exe',
  'C:\\laragon\\bin\\mysql\\mysql-8.0.30-winx64\\bin\\mysqldump.exe',
  'mysqldump'
];

let mysqldumpExec = candidatePaths.find(p => {
  if (p === 'mysqldump') return true;
  return fs.existsSync(p);
}) || 'mysqldump';

console.log(`[1/4] Running mysqldump using "${mysqldumpExec}" for database "${dbName}"...`);

const env = { ...process.env, MYSQL_PWD: dbPassword };
const dumpArgs = [
  '-h', dbHost,
  '-P', String(dbPort),
  '-u', dbUser,
  '--single-transaction',
  '--quick',
  '--routines',
  '--triggers',
  '--events',
  '--hex-blob',
  '--set-gtid-purged=OFF',
  '--no-tablespaces',
  '--default-character-set=utf8mb4',
  dbName
];

const proc = spawnSync(mysqldumpExec, dumpArgs, {
  env,
  maxBuffer: 200 * 1024 * 1024,
  encoding: 'utf8'
});

if (proc.error) {
  console.error('Failed to run mysqldump:', proc.error.message);
  process.exit(1);
}

if (proc.status !== 0) {
  console.error('mysqldump exited with error code', proc.status);
  console.error(proc.stderr);
  process.exit(1);
}

const rawSql = proc.stdout;
console.log(`[2/4] mysqldump succeeded (${(rawSql.length / (1024 * 1024)).toFixed(2)} MB output).`);

// Remove DEFINER clauses so that imports never fail on servers where root@localhost doesn't exist or SUPER privileges are disallowed
console.log('[3/4] Sanitizing triggers and routines for remote server compatibility (stripping DEFINER)...');
const cleanSql = rawSql
  .replace(/\/\*!50017 DEFINER=`[^`]+`@`[^`]+`\*\//g, '')
  .replace(/\/\*!50020 DEFINER=`[^`]+`@`[^`]+`\*\//g, '');

const outputDir = path.resolve(__dirname, '../../');

// 1. Standard server-ready dump (can be imported into ANY target database name)
const standardDumpPath = path.join(outputDir, 'chatbot_saas_dump.sql');
fs.writeFileSync(standardDumpPath, cleanSql, 'utf8');

// 2. Dump with CREATE DATABASE IF NOT EXISTS + USE statement included
const withDbHeader = [
  '--',
  `-- Database: \`${dbName}\``,
  '--',
  `CREATE DATABASE /*!32312 IF NOT EXISTS*/ \`${dbName}\` /*!40100 DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci */;`,
  `USE \`${dbName}\`;\n\n`
].join('\n');

const withDbSql = cleanSql.replace(/--\s*-- Table structure for table/i, withDbHeader + '-- Table structure for table');
const withDbDumpPath = path.join(outputDir, 'chatbot_saas_with_database.sql');
fs.writeFileSync(withDbDumpPath, withDbSql, 'utf8');

// 3. High-compression gzip archive (ready for fast upload/scp/sftp/phpMyAdmin)
const gzPath = path.join(outputDir, 'chatbot_saas_dump.sql.gz');
const gzipped = zlib.gzipSync(Buffer.from(cleanSql, 'utf8'), { level: 9 });
fs.writeFileSync(gzPath, gzipped);

console.log('[4/4] Dump files created successfully:\n');

function formatFileDetails(filePath) {
  const stat = fs.statSync(filePath);
  const hash = crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
  return {
    file: path.basename(filePath),
    path: filePath,
    sizeMB: (stat.size / (1024 * 1024)).toFixed(2) + ' MB',
    sizeBytes: stat.size.toLocaleString() + ' bytes',
    sha256: hash
  };
}

const files = [standardDumpPath, withDbDumpPath, gzPath].map(formatFileDetails);
console.table(files);

// Summary verification
const tableMatches = cleanSql.match(/CREATE TABLE `([^`]+)`/g) || [];
const triggerMatches = cleanSql.match(/CREATE.*?TRIGGER `([^`]+)`/gi) || [];
const insertMatches = cleanSql.match(/INSERT INTO `([^`]+)`/g) || [];

console.log(`\nVerification Summary:`);
console.log(`- Total Tables: ${tableMatches.length}`);
console.log(`- Total Triggers: ${triggerMatches.length}`);
console.log(`- Tables with Data (INSERT statements): ${insertMatches.length}`);
console.log(`- Character Set: UTF-8 (utf8mb4)`);
