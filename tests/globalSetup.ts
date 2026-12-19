export default async function setup() {
  const { pool } = await import('../src/lib/db.js');
  const { migrate } = await import('../src/migrate.js');
  await pool.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await migrate();
  await pool.end();
}
