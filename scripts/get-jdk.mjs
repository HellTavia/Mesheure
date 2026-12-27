// Télécharge un JDK 21 portable dans %LOCALAPPDATA%\MesHeures\jdk21.
// Essaie plusieurs sources : Microsoft Build of OpenJDK, puis Eclipse Temurin.
import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'

const SOURCES = [
  ['Microsoft OpenJDK 21', 'https://aka.ms/download-jdk/microsoft-jdk-21-windows-x64.zip'],
  ['Eclipse Temurin 21', 'https://api.adoptium.net/v3/binary/latest/21/ga/windows/x64/jdk/hotspot/normal/eclipse'],
  ['Eclipse Temurin 21 (GitHub)', 'https://github.com/adoptium/temurin21-binaries/releases/download/jdk-21.0.8%2B9/OpenJDK21U-jdk_x64_windows_hotspot_21.0.8_9.zip']
]
const base = process.env.LOCALAPPDATA || process.env.USERPROFILE || process.cwd()
const dest = path.join(base, 'MesHeures', 'jdk21')
const zip = path.join(process.env.TEMP || dest, 'jdk21.zip')
fs.mkdirSync(dest, { recursive: true })

async function download(url) {
  const r = await fetch(url, { redirect: 'follow' })
  if (!r.ok || !r.body) throw new Error('HTTP ' + r.status)
  const total = Number(r.headers.get('content-length')) || 0
  const out = fs.createWriteStream(zip)
  let got = 0, last = -1
  for await (const chunk of r.body) {
    out.write(chunk); got += chunk.length
    const pct = total ? Math.floor(got / total * 100) : -1
    if (pct !== last && pct % 5 === 0) { process.stdout.write(`\r  ${pct}%  (${(got / 1048576).toFixed(0)} Mo)   `); last = pct }
  }
  await new Promise((ok, ko) => out.end(err => (err ? ko(err) : ok())))
  if (got < 50 * 1048576) throw new Error('fichier incomplet (' + got + ' octets)')
  console.log(`\r  Téléchargé : ${(got / 1048576).toFixed(0)} Mo           `)
}

let done = false
for (const [name, url] of SOURCES) {
  console.log('  Source : ' + name)
  try { await download(url); done = true; break }
  catch (e) { console.log('\n  Échec : ' + ((e.cause && e.cause.code) || e.message)) }
}
if (!done) { fs.rmSync(zip, { force: true }); process.exit(1) }

console.log('  Décompression...')
try { execFileSync('tar', ['-xf', zip, '-C', dest], { stdio: 'inherit' }) }
catch (e) {
  execFileSync('powershell', ['-NoProfile', '-Command', `Expand-Archive -LiteralPath '${zip}' -DestinationPath '${dest}' -Force`], { stdio: 'inherit' })
}
fs.rmSync(zip, { force: true })
console.log('  JDK 21 installé dans ' + dest)
