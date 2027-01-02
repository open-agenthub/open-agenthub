// account.mjs <folder>: a made-up account in the format of signal-cli 0.13 (account file 10), with fresh random keys.
// Nobody ever registered it. signal-cli makes the database itself when it opens the account.
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

const data = path.join(process.argv[2], 'data'), random = n => crypto.randomBytes(n).toString('base64')
const identity = () => {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('x25519')
  const raw = key => Buffer.from(key.d ?? key.x, 'base64url')
  return { identityPrivateKey: raw(privateKey.export({ format: 'jwk' })).toString('base64'), identityPublicKey: Buffer.concat([Buffer.from([5]), raw(publicKey.export({ format: 'jwk' }))]).toString('base64') }
}
const part = serviceId => ({ serviceId, registrationId: crypto.randomInt(1, 16380), ...identity(), nextPreKeyId: 1, nextSignedPreKeyId: 1, activeSignedPreKeyId: -1, nextKyberPreKeyId: 1, activeLastResortKyberPreKeyId: -1 })
const number = '+15550000009', aci = crypto.randomUUID()

fs.mkdirSync(data, { recursive: true, mode: 0o700 })
fs.writeFileSync(path.join(data, '100001'), JSON.stringify({
  version: 10, timestamp: Date.now(), serviceEnvironment: 'LIVE', registered: true, number, deviceId: 1, isMultiDevice: false, password: random(18),
  aciAccountData: part(aci), pniAccountData: part('PNI:' + crypto.randomUUID()), profileKey: random(32)
}), { mode: 0o600 })
fs.writeFileSync(path.join(data, 'accounts.json'), JSON.stringify({ accounts: [{ path: '100001', environment: 'LIVE', number, uuid: aci }], version: 2 }), { mode: 0o600 })
