#!/usr/bin/env node
'use strict'

// Fail CI if the publishable npm tarball contains local credentials, imported
// source scripts, certificates, backups, or tooling state.
const { spawnSync } = require('child_process')
const path = require('path')

const root = path.resolve(__dirname, '..')
// npm.cmd cannot be spawned directly on Windows without a shell. When invoked
// through an npm script, run npm's JS entrypoint with the current Node binary.
const npmCli = process.env.npm_execpath
const command = npmCli ? process.execPath : (process.platform === 'win32' ? 'npm.cmd' : 'npm')
const args = npmCli ? [npmCli, 'pack', '--dry-run', '--json'] : ['pack', '--dry-run', '--json']
const result = spawnSync(command, args, {
  cwd: root,
  encoding: 'utf8',
  maxBuffer: 8 * 1024 * 1024,
})
if (result.error) throw result.error
if (result.status !== 0) {
  process.stderr.write(result.stderr || result.stdout)
  process.exit(result.status || 1)
}

const [manifest] = JSON.parse(result.stdout)
const forbidden = file => {
  const parts = file.split('/')
  const base = parts[parts.length - 1]
  const directories = parts.slice(0, -1)
  if (directories.some(dir => ['.git', '.qoder', '.agents', '.idea', '.vscode', 'sources', 'source', '_backup', 'backup', 'backups', '.deploy-backups', '.design-backups', 'release', 'dist', 'node_modules'].includes(dir))) return true
  if (base === '.env' || (base.startsWith('.env.') && base !== '.env.example')) return true
  if (/\.(key|pem|pfx|p12|crt|csr|srl)$/i.test(base)) return true
  if (/^(debug-|diag-)/.test(base) || /-(out|err)\.txt$/.test(base) || /\.(log|tgz|zip)$/.test(base)) return true
  return false
}
const leaked = manifest.files.map(file => file.path).filter(forbidden)
if (leaked.length) {
  console.error(`npm package contains forbidden files:\n${leaked.join('\n')}`)
  process.exit(1)
}
const required = ['app.js', 'package.json', 'certs/ca.cnf', 'certs/leaf.cnf', 'scripts/generate-certs.sh', 'scripts/check-certs.js', 'src/admin/public/index.html']
const files = new Set(manifest.files.map(file => file.path))
const missing = required.filter(file => !files.has(file))
if (missing.length) {
  console.error(`npm package is missing runtime files:\n${missing.join('\n')}`)
  process.exit(1)
}
console.log(`npm package check passed: ${manifest.entryCount} files, no forbidden release content.`)
