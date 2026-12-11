#!/usr/bin/env node
// List what `npm pack` would put in the tarball and refuse files that must not
// be published: tests and their fixtures, .env files, keys and certificates,
// an .npmrc. Run it after the build (dist/ must exist), from the package root.
//
//   node .github/scripts/pack-contents.mjs [--allow <regex>]
//
// --allow exempts paths on purpose (e.g. a scaffold template that ships its own
// test). Nothing is written: this is `npm pack --dry-run`.
import { execFileSync } from 'node:child_process'

const args = process.argv.slice(2)
const allow = args[0] === '--allow' ? new RegExp(args[1]) : null

const FORBIDDEN = [
  [/(^|\/)__tests__\//, 'test directory'],
  [/\.(test|spec)\.[cm]?[jt]sx?$/, 'test file'],
  [/(^|\/)(test|tests|fixtures?|__fixtures__|__mocks__)\//, 'test or fixture directory'],
  [/(^|\/)\.env($|\.)/, '.env file'],
  [/\.(pem|key|p12|pfx|crt|der)$/, 'key or certificate'],
  [/(^|\/)id_(rsa|dsa|ecdsa|ed25519)/, 'ssh key'],
  [/(^|\/)\.npmrc$/, '.npmrc'],
]

const out = execFileSync('npm', ['pack', '--dry-run', '--json', '--ignore-scripts'], { encoding: 'utf8' })
const [pack] = JSON.parse(out)
const files = pack.files.map((f) => f.path).sort()

const problems = []
for (const path of files) {
  if (allow?.test(path)) continue
  for (const [re, what] of FORBIDDEN) if (re.test(path)) problems.push(`${path} (${what})`)
}

console.log(`${pack.name}@${pack.version}: ${files.length} files, ${pack.size} bytes packed, ${pack.unpackedSize} unpacked`)
for (const path of files) console.log(`  ${path}`)
if (problems.length) {
  console.error(`::error::the tarball would publish ${problems.length} file(s) it must not:\n  - ${problems.join('\n  - ')}`)
  process.exit(1)
}
console.log('no tests, fixtures, .env files or keys in the tarball')
