# @bilzxball/bailyes-2k26

A WebSocket-based TypeScript library for the WhatsApp Web multi-device API — a maintained fork of [WhiskeySockets/Baileys](https://github.com/WhiskeySockets/Baileys) with extra subsystems on top: sticker toolkit (image / video / audio / sticker packs), phone-number & LID identity helpers, anti-bug and anti-tele guards, username resolution, a MEX/GraphQL client, an interop identity router, rich messages, status (group status & status reactions), blocklist helpers and durable store persistence.

- Package: `@bilzxball/bailyes-2k26` · version `7.0.0-rc14`
- Module format: **ESM only** · Runtime: **Node.js >= 20**
- No Selenium / Chromium / headless browser — it speaks the WhatsApp Web WebSocket protocol directly

| Check | Result |
| --- | --- |
| Unit / integration tests | **75 suites · 1.191 tests passing** |
| Type check (`tsc --noEmit`) | **0 errors** |
| Lint (`eslint src`) | **0 errors** · 261 warnings |
| Build (`yarn build`) | OK · **508 named exports** in `lib/index.js` |

---

## Table of contents

1. [Requirements & install](#requirements--install)
2. [Quick start](#quick-start)
3. [Configuration](#configuration)
4. [Core messaging](#core-messaging)
5. [Code blocks](#code-blocks)
6. [Rich messages](#rich-messages)
7. [Status: broadcast, group status, reactions](#status-broadcast-group-status-reactions)
8. [Stickers](#stickers)
9. [Sticker packs](#sticker-packs)
10. [Bulk send & message deletion](#bulk-send--message-deletion)
11. [Blocklist](#blocklist)
12. [Usernames](#usernames)
13. [MEX / GraphQL](#mex--graphql)
14. [Interop router](#interop-router)
15. [AI group helpers](#ai-group-helpers)
16. [noSelfSync](#noselfsync)
17. [Store & persistence](#store--persistence)
18. [Groups, communities, channels, business](#groups-communities-channels-business)
19. [Events](#events)
20. [Limits & constants](#limits--constants)
21. [Development](#development)
22. [Reality check](#reality-check)
23. [Credits & license](#credits--license)

---

## Requirements & install

```bash
# Node.js 20+
node -v

yarn add @bilzxball/bailyes-2k26
# or: npm i @bilzxball/bailyes-2k26
```

Optional peer dependencies (auto-detected, never hard-required):

| Package | Used for |
| --- | --- |
| `sharp` / `jimp` | image → WebP sticker conversion |
| `link-preview-js` | link previews (`getUrlInfo`) |
| `audio-decode` | audio sticker waveform helpers |
| `ffmpeg` (system binary) | audio/video sticker transcoding |

---

## Quick start

```ts
import makeWASocket, { useMultiFileAuthState, DisconnectReason } from '@bilzxball/bailyes-2k26'
import P from 'pino'

const logger = P({ level: 'info' })

const { state, saveCreds } = await useMultiFileAuthState('./auth')
const sock = makeWASocket({ auth: state, logger })

sock.ev.on('creds.update', saveCreds)

sock.ev.on('connection.update', ({ connection, lastDisconnect, qr }) => {
  if (qr) console.log('QR:', qr) // render it yourself; printing is client side
  if (connection === 'close') {
    const shouldReconnect =
      lastDisconnect?.error?.output?.statusCode !== DisconnectReason.loggedOut
    if (shouldReconnect) console.log('reconnecting…')
  }
  if (connection === 'open') console.log('connected as', sock.user?.id)
})

sock.ev.on('messages.upsert', async ({ messages, type }) => {
  if (type !== 'notify') return
  const msg = messages[0]
  if (!msg.message || msg.key.fromMe) return

  await Promise.all([
    sock.readMessages([msg.key]),
    sock.sendMessage(msg.key.remoteJid!, { text: 'pong' })
  ])
})
```

Pairing code instead of QR (QR printing in terminal was removed upstream):

```ts
if (!sock.authState.creds.registered) {
  const phoneNumber = '628123456789' // digits only, country code, no +
  const code = await sock.requestPairingCode(phoneNumber)
  console.log('pairing code:', code) // 8 characters, enter on the phone
}
```

---

## Configuration

All options are optional except `auth`. New fork-specific options are marked ★.

| Option | Type | Default | Notes |
| --- | --- | --- | --- |
| `auth` | `AuthenticationState` | — | from `useMultiFileAuthState` or your own store |
| `logger` | `ILogger` | pino, level `warn` | `pino({ level: 'silent' })` to mute |
| `browser` | `[string,string,string]` | `Browsers.macOS('Chrome')` | use `Browsers.ubuntu('Chrome')` etc. |
| `version` | `[number,number,number]` | from `fetchLatestBaileysVersion()` | pin if handshake breaks |
| `markOnlineOnConnect` | `boolean` | `true` | `false` keeps you "offline" |
| `syncFullHistory` | `boolean` | `true` | `false` for lighter sync |
| `emitOwnEvents` | `boolean` | `true` | emit events for your own sends |
| `defaultQueryTimeoutMs` | `number` | `60000` | IQ query timeout |
| `connectTimeoutMs` | `number` | `20000` | socket connect timeout |
| `keepAliveIntervalMs` | `number` | `30000` | WebSocket ping interval |
| `maxMsgRetryCount` | `number` | `5` | decryption retries |
| `getMessage` | `(key) => Promise<IMessage>` | — | **required for retries/receipts** on your own messages |
| `shouldIgnoreJid` | `(jid) => boolean` | — | skip chats entirely |
| `cachedGroupMetadata` | `(jid) => Promise<GroupMetadata>` | — | speeds up group sends |
| `senderAsnycAntiBug` / `senderAsyncAntiBug` | `AntiBugConfig` | — | anti-bug guard (both spellings accepted) |
| `antiTele` | `AntiTeleConfig` | — | reject/handle incoming calls |
| ★ `noSelfSync` | `boolean` | `false` | skip own messages when emitting `messages.upsert` |
| ★ `noSelfSyncJids` | `string[]` | every chat | scope `noSelfSync` to specific chats |
| ★ `usernameCacheTtlMs` | `number` | `300000` | username resolution cache TTL |
| ★ `usernameCacheMaxEntries` | `number` | `500` | cache size cap |
| ★ `mexQueryTimeoutMs` | `number` | `60000` | MEX/GraphQL request timeout |

---

## Core messaging

```ts
await sock.sendMessage(jid, { text: 'halo' })
await sock.sendMessage(jid, { text: 'caption', linkPreview: { 'matched-text': 'https://…' } })
await sock.sendMessage(jid, { image: { url: './photo.jpg' }, caption: 'foto' })
await sock.sendMessage(jid, { video: buffer, caption: 'video', gifPlayback: true })
await sock.sendMessage(jid, { audio: buffer, mimetype: 'audio/mp4', ptt: true })
await sock.sendMessage(jid, { document: buffer, mimetype: 'application/pdf', fileName: 'a.pdf' })
await sock.sendMessage(jid, { location: { degreesLatitude: -7.3, degreesLongitude: 108.2 } })
await sock.sendMessage(jid, { contacts: { displayName: 'Budi', contacts: [{ vcard: '…' }] } })
await sock.sendMessage(jid, { react: { text: '🔥', key: msg.key } })       // remove: text ''
await sock.sendMessage(jid, { poll: { name: 'Pilih?', values: ['A', 'B'] } })
await sock.sendMessage(jid, { forward: msg, force: true })
await sock.sendMessage(jid, { delete: msg.key })                          // revoke
await sock.sendMessage(jid, { buttons: [...], text: 'Pilih' })            // interactive
await sock.sendMessage(jid, { sections: [...], title: '…', text: '…' })   // list message
await sock.sendMessage(jid, { groupStatus: true, text: 'status grup' })   // group status wrapper
```

Helpers worth knowing:

| Function | Purpose |
| --- | --- |
| `buildButtonsMessage`, `buildListMessage`, `buildTemplateMessage`, `buildInteractiveMessage`, `buildCarouselMessage` | interactive builders |
| `getAggregateVotesInPollMessage` | tally polls (incl. `pollCreationMessageV4/V5`) |
| `getAggregateResponsesInEventMessage` | tally event RSVPs |
| `downloadMediaMessage` / `downloadContentFromMessage` | download media to buffer/stream |
| `getUrlInfo` | link preview metadata |
| `generateForwardMessageContent` | build a forwarded payload |

---

## Code blocks

WhatsApp only renders **triple-backtick fences** (monospace). No HTML, no coloured syntax highlighting.

```ts
await sock.sendCodeBlock(jid, 'const a = 1\nconsole.log(a)', 'javascript')
await sock.sendCodeBlock(jid, 'print(1)', 'python', { caption: 'Contoh', quoted: msg })

sock.formatCodeBlock('SELECT 1', 'sql') // "```sql\nSELECT 1\n```"
```

Rules: language must match `[a-z0-9+#._-]{1,32}`, inner fences are escaped with a zero-width space, empty code throws `400`, more than **60 000** characters throws `413`.

---

## Rich messages

Rich responses (`richResponseMessage` wrapped in `botForwardedMessage`) render tables, code blocks and citation links **on clients that support them**.

```ts
await sock.sendRichMessage(jid, {
  headerText: 'Ringkasan',
  contentText: 'Data terbaru:',
  code: 'const a = 1',
  language: 'javascript',
  table: [['Nama', 'Nilai'], ['a', '1']],
  links: [{ text: 'Sumber', url: 'https://example.com', title: 'Example' }],
  footerText: 'kaki',
  disclaimerText: 'dibuat AI'
}, { quoted: msg })

// sub-message array or plain string also accepted
await sock.sendRichMessage(jid, [{ text: 'halo' }, { table: [['a', 'b']] }])
await sock.sendRichMessage(jid, 'halo')
```

| Helper | Purpose |
| --- | --- |
| `sock.richMessage.build(content)` | build the payload without sending |
| `sock.richMessage.isRichMessage(msg)` | detect rich messages (including view-once/ephemeral wrapped) |
| `sock.richMessage.tokenize(code, language)` | highlight tokenizer (`keyword`/`string`/`comment`/`number`) |
| `sock.richMessage.supportedLanguages` | languages known to `LANGUAGE_KEYWORDS` |

Validation: text fields ≤ 65 536 characters, `table` rows must be non-empty arrays of strings, every `links[i]` needs a `url` string.

---

## Status: broadcast, group status, reactions

```ts
// ordinary status (visible to whoever you put in statusJidList)
await sock.sendMessage('status@broadcast', { text: 'halo' }, { statusJidList: ['628…@s.whatsapp.net'] })

// read a status (receipt carries the author as participant)
await sock.readMessages([{ remoteJid: 'status@broadcast', id: 'ABC', participant: '628…@s.whatsapp.net' }])

// group status — wrapped in groupStatusMessageV2 + contextInfo.isGroupStatus
await sock.sendGroupStatus('1203@g.us', { text: 'promo hari ini' })
await sock.sendGroupStatus('1203@g.us', { image: buf, caption: 'foto' }, {
  statusJidList: ['628…@s.whatsapp.net'], // default: derived from group metadata
  includeSelf: false,
  excludeJids: ['628…@s.whatsapp.net'],
  target: 'status' // 'status' → status@broadcast (default) | 'group' → group JID (experimental)
})

// react to somebody's status
await sock.sendStatusReaction('628…@s.whatsapp.net', 'STATUS_ID', '🔥')
await sock.sendStatusReaction('628…@s.whatsapp.net', 'STATUS_ID', '', { remove: true })
```

Utilities: `buildStatusMessageKey`, `collectGroupStatusJidList`, `isStatusMessageKey`, `assertStatusId`, `assertGroupJid`, `STATUS_BROADCAST_JID`, `sock.status.isStatusMessageKey`, `sock.status.statusJid`.

> There is **no such thing as reacting with a sticker**. `ReactionMessage` only carries `key`, `text`, `groupingKey`, `senderTimestampMs`. A sticker that looks like a reaction is a sticker sent with `{ quoted }` — use `sock.sendMessage(jid, { sticker }, { quoted: key })`.

Channel (newsletter) reactions have their own method: `sock.newsletterReactMessage(jid, serverId, '🔥')`.

---

## Stickers

```ts
// image → 512×512 WebP
const webp = await sock.sticker.image(bufferOrUrl, { packname: 'Pack', author: 'Me' })
await sock.sendMessage(jid, { sticker: webp }, { quoted: msg })

// video → silent animated WebP
await sock.sendVideoAsSticker(jid, videoBuffer, { quoted: msg })

// audio → "audio sticker" (visual sticker + audio payload attached)
await sock.sticker.audio(jid, { audio: audioBuffer, image: coverBuffer }, { quoted: msg })

// metadata & inspection
sock.sticker.isSticker(buffer)         // boolean
sock.sticker.inspect(buffer)           // validated info or throws
await sock.sticker.metadata.create({ packname: 'X' })
```

Namespace map:

| Namespace | Contents |
| --- | --- |
| `sock.sticker.image` | convert/send image stickers |
| `sock.sticker.video` | convert/send animated stickers |
| `sock.sticker.pack` | `create`, `import`, `StickerPack`, `limits` |
| `sock.sticker.metadata` | `create`, `buildExif`, `read`, `apply`, `resolve`, `whatsappSupportedFields` |
| `sock.sticker.audio` | callable + `prepare`, `fromMessage`, `before`, `sessions`, `startSession`, `getSession`, `cancelSession`, `clearSessions`, `inspectProtoSupport` |
| `sock.sendImageAsSticker` / `sock.sendVideoAsSticker` | one-call convert + send (supports `quoted`) |

Limits: 512 px dimension, image ≤ 15 MB, video ≤ 25 MB, audio ≤ 20 MB, animated WebP output ≤ 900 KB, sticker video ≤ 10 s, audio ≤ 25 s, metadata text 128 / label 256 / URL 512 / 30 tags × 32 chars.

---

## Sticker packs

A "sticker pack message" is **one** message containing a cover plus up to 60 stickers — this is what WhatsApp renders as a pack card (publisher name, sticker tray), not a reaction.

```ts
await sock.sendStickerPack(jid, {
  stickers: [
    webpBuffer,
    'https://example.com/a.webp',
    { data: buf, isAnimated: true, emojis: ['🔥'], accessibilityLabel: 'duck' }
  ],
  cover: coverBuffer,   // optional → first sticker is used
  name: 'Duck Pack',
  publisher: 'jOUGA-MD',
  description: 'pack duck',
  emojis: ['✨'],       // default emoji for items without their own
  quoted: msg
})

sock.stickerPack.maxStickers // 60
await sock.stickerPack.send(jid, { files: [buf1, buf2], name: 'X' })
```

Rules: 1–60 stickers (hard protocol limit), cover required in the payload, ≤ 1 MB per sticker, non-WebP input is converted automatically.

`prepareStickerPackMessage` is what `sendMessage(jid, { stickers, cover, name, publisher, description })` calls — the helper above is a validated shortcut.

---

## Bulk send & message deletion

```ts
const { sent, failed, skipped } = await sock.sendMessageMembers('1203@g.us', { text: 'halo' }, {
  onlyAdmins: false,
  includeSelf: false,
  excludeJids: ['628…@s.whatsapp.net'],
  delayMs: 1500,
  onError: (jid, err) => console.warn(jid, err)
})
// sent: string[] · failed: { jid, error }[] · skipped: string[] (self / duplicates / excluded / non-admin)
```

```ts
const { revoked, local, key } = await sock.deleteMessage(jid, { id, fromMe: true }, {
  forEveryone: true,     // default: revoke for everyone
  participant: '628…'    // required when deleting somebody else's group message (admin only)
})
```

- `forEveryone: true` performs a real revoke; if the message is not yours you must be a group admin, otherwise `403`.
- `forEveryone: false` is **local only** — it emits `messages.delete` and never claims the message disappeared on recipients.

---

## Blocklist

```ts
const state = await sock.blockContact('628…@s.whatsapp.net')     // { jid, blocked: true, updatedAt }
await sock.unblockContact('628…@s.whatsapp.net')
const list = await sock.getBlocklist({ refresh: true })          // string[]
const blocked = await sock.isBlocked('628…@s.whatsapp.net')      // resolves PN↔LID via lidMapping
sock.blocklist.size()
```

Only user JIDs are accepted (`@s.whatsapp.net`, `@lid`, `@hosted`, `@hosted.lid`); groups/newsletters/status throw `400`. Server errors (for example a missing LID mapping) propagate untouched and do not poison the cache.

---

## Usernames

```ts
const one = await sock.username.resolve('@alice')                  // { username, jid?, lid?, found }
const many = await sock.username.resolveMany(['bob', { username: 'carol', usernameKey: 'pin123' }])
sock.username.cacheKey('alice'); sock.username.invalidate('alice')
sock.username.clearCache(); sock.username.getCacheStats()          // { size }
```

Resolution uses the real USync path (`USyncQuery().withContactProtocol().withUsernameProtocol()` + `USyncUser.withUsername/withUsernameKey`) and matches the returned `username` field. **A username is never converted into a phone number** — only the server-returned `jid` / `lid` are exposed.

Pure helpers: `validateUsername`, `normalizeUsername`, `parseUsername`, `isUsernameIdentifier`, `stripUsernamePrefix`, `usernameCacheKey`, `resolveUsernames`, `UsernameCache`.

---

## MEX / GraphQL

```ts
const data = await sock.mex.execute({ input: { … } }, 'xwa2_query_id', 'xwa2_data_path')
const raw = await sock.mex.executeRaw({ input: { … } }, 'xwa2_query_id')
const node = sock.mex.buildRequest({ input: { … } }, 'xwa2_query_id') // BinaryNode 'w:mex'

import { createMexClient } from '@bilzxball/bailyes-2k26'
const client = createMexClient({ query, generateMessageTag, timeoutMs: 30_000 })
```

Exports: `createMexClient`, `buildMexRequest`, `parseMexResponse`, `assertMexSuccess`, `assertMexVariables`, `assertMexQueryId`, `pickMexData`, `readMexPayload`, `mexQueryError`, plus the legacy `executeWMexQuery` (now delegating to the same client).

Errors are `Boom` with `payload` and the GraphQL `extensions.error_code` when present; timeouts surface as `408`.

---

## Interop router

```ts
await sock.interop.resolveTarget('628…@s.whatsapp.net')   // { jid, lid? }
await sock.interop.route('alice', jid => sock.sendMessage(jid, { text: 'x' }))
sock.interop.registerAdapter(adapter)
sock.interop.adapters()                                   // ['whatsapp']
```

Identity types detected: `pn`, `lid`, `username`, `group`, `newsletter`, `broadcast`, `bot`, `unknown`. Non-WhatsApp networks throw `UnsupportedNetworkError` — no other platform is faked.

---

## AI group helpers

```ts
sock.aiGroup.isAiBot('13135550002@bot')      // true
sock.aiGroup.isAiMessage(msg)                // forwarded AI bot / botMetadata / forwardedAiBotMessageInfo
sock.aiGroup.extractAiBotMentions(text)      // ['…@bot']
await sock.aiGroup.listBots(groupJid)
await sock.aiGroup.buildMentions(groupJid)   // { mentions, text }
await sock.aiGroup.sendPrompt(groupJid, 'halo', { mentionBots: true, quoted })
const off = sock.aiGroup.onAiMessage(msg => {})  // returns unsubscribe
```

Built only from observed fields (bot participants, mentions, `ai: true` on send). No undocumented AI endpoint is claimed.

---

## noSelfSync

```ts
makeWASocket({ auth: state, noSelfSync: true, noSelfSyncJids: ['1203@g.us'] })
```

Own (`fromMe`) messages are skipped before `messages.upsert` is emitted, so handlers do not reprocess what the bot just sent. Sending, receipts and delivery statuses are unaffected. Utilities: `isSelfSyncMessage`, `shouldSkipSelfSync`, `safeProcessMessage`.

---

## Store & persistence

```ts
import { makeInMemoryStore } from '@bilzxball/bailyes-2k26'

const store = makeInMemoryStore({ logger: sock.logger })
store.bind(sock.ev)

store.writeToFile('./store.json')          // atomic: tmp file + fsync + rename
store.readFromFile('./store.json')         // true/false, survives corrupt JSON
const stop = store.writeToFileInterval('./store.json', 30_000)

const persistence = store.attachPersistence(sock.ev, {
  path: './store.json',
  intervalMs: 30_000,
  immediate: false,
  handleSignals: true,                     // flush on SIGINT/SIGTERM
  onError: err => logger.error({ err }, 'store save failed')
})
persistence.save(); persistence.stats(); persistence.stop()
```

Behaviour: writes only when dirty, timer is `unref()`-ed (never keeps the process alive), no leftover `.tmp-*` files, and concurrent writes still produce valid JSON. Low-level helpers: `writeSnapshotAtomic`, `readSnapshotFile`, `validateStoreSnapshot`, `createFilePersistence`, `restoreSnapshot`, `StorePersistenceError`.

---

## Groups, communities, channels, business

**Groups** — `groupCreate(subject, participants)`, `groupMetadata`, `groupLeave`, `groupUpdateSubject`, `groupUpdateDescription`, `groupParticipantsUpdate`, `groupRequestParticipantsList`, `groupRequestParticipantsUpdate`, `groupInviteCode`, `groupRevokeInvite`, `groupAcceptInvite`, `groupRevokeInviteV4`, `groupAcceptInviteV4`, `groupGetInviteInfo`, `groupToggleEphemeral`, `groupSettingUpdate`, `groupMemberAddMode`, `groupJoinApprovalMode`

**Communities** — `communityCreate(subject, body)`, `communityCreateGroup(subject, participants, parentJid)`, `communityMetadata`, `communityLeave`, `communityUpdateSubject`, `communityUpdateDescription`, `communityLinkGroup`, `communityUnlinkGroup`, `communityFetchLinkedGroups`, `communityParticipantsUpdate`, `communityRequestParticipantsList`, `communityRequestParticipantsUpdate`, `communityInviteCode`, `communityRevokeInvite`, `communityAcceptInvite`, `communityAcceptInviteV4`, `communityGetInviteInfo`, `communityToggleEphemeral`, `communitySettingUpdate`, `communityMemberAddMode`, `communityJoinApprovalMode`

**Channels (newsletter)** — `newsletterCreate(name, description?)`, `newsletterUpdate`, `newsletterMetadata`, `newsletterSubscribers`, `newsletterFollow`, `newsletterUnfollow`, `newsletterMute`, `newsletterUnmute`, `newsletterUpdateName`, `newsletterUpdateDescription`, `newsletterUpdatePicture`, `newsletterRemovePicture`, `newsletterReactMessage`, `newsletterFetchMessages`, `newsletterAdminCount`, `newsletterChangeOwner`, `newsletterDemote`, `newsletterDelete`

**Business** — `getCatalog`, `getCollections`, `getOrderDetails`, `productCreate`, `productUpdate`, `productDelete`, `getBusinessProfile`, `updateBusinessProfile`, `updateCoverPhoto`

Example group creation with settings applied afterwards:

```ts
const group = await sock.groupCreate('Tim Sales', ['628…@s.whatsapp.net', '628…@s.whatsapp.net'])
await sock.groupSettingUpdate(group.id, 'announcement')
await sock.groupToggleEphemeral(group.id, 86_400)
await sock.groupMemberAddMode(group.id, 'admin_add')
await sock.groupJoinApprovalMode(group.id, 'on')
```

`groupCreate` does not validate the subject or the participant list locally — invalid input is rejected by the server.

---

## Events

`sock.ev.on(event, handler)` — 33 typed events:

```
connection.update · creds.update · messaging-history.set · messaging-history.status
chats.upsert · chats.update · chats.delete · chats.lock · contacts.upsert · contacts.update
lid-mapping.update · presence.update · settings.update
messages.upsert · messages.update · messages.delete · messages.reaction · messages.media-update
message-receipt.update · message-capping.update
groups.upsert · groups.update · group-participants.update · group.join-request · group.member-tag.update
blocklist.set · blocklist.update · labels.edit · labels.association
newsletter.reaction · newsletter.view · newsletter-participants.update · newsletter-settings.update
```

Use `makeEventBuffer` / `ev.process(handler)` when you need events buffered while a handler is still running.

---

## Limits & constants

| Constant | Value |
| --- | --- |
| `MAX_STICKER_PACK_STICKERS` | 60 (per sent pack) |
| `DEFAULT_MAX_PACK_STICKERS` | 30 (local pack export) |
| `STICKER_DIMENSION` | 512 |
| `DEFAULT_MAX_IMAGE_BYTES` / `VIDEO` / `AUDIO` | 15 MB / 25 MB / 20 MB |
| `DEFAULT_MAX_ANIMATED_STICKER_BYTES` | 900 KB |
| Code block length | 60 000 characters |
| Rich message text | 65 536 characters |
| Username length | 3–35 characters |
| Username cache | 5 min TTL · 500 entries |
| MEX timeout | 60 s (default) |
| Store persistence interval | 1 s – 24 h |
| Phone digits | 4–17 (`MIN_NUMBER_DIGITS` / `MAX_NUMBER_DIGITS`) |

---

## Development

```bash
corepack yarn install          # install (Node >= 20)
corepack yarn build            # tsc → lib/ + tsc-esm-fix
yarn test                      # jest: unit + integration (75 suites)
yarn test:e2e                  # live connection tests (*.test-e2e.ts), needs a real account
yarn lint                      # tsc --noEmit + eslint
yarn format                    # prettier
yarn example                   # run Example/example.ts
```

Repo layout:

```
src/
  Socket/      socket layers (socket, chats, groups, communities, newsletter, business,
               messages-send/recv, costumpairing, username, interop, ai-group,
               advanced-send, rich-send, status, blocklist, sticker-pack-send, mex-client)
  Utils/       messages, media, crypto, signal, history, chat state, code-block,
               username, self-sync, status, rich messages, sticker pack
  Store/       in-memory store, KeyedDB, object repository, file persistence
  Identity/    phone numbers, countries, identifiers, LID resolver
  anti-bug/    message threat detection (defensive only)
  anti-tele/   call handling
  sticker/     image / video / audio / pack / metadata toolkit
  WAProto/     generated protobuf bindings
  WAUSync/     USync query + protocols (device, status, LID, username, bot profile)
  Interop/     identity detection + adapter router
  Mex/         MEX/GraphQL client (builder, parser, errors)
WAProto/       protobuf definitions (.proto + generated)
Example/       runnable example bot
scripts/       dev tooling (comment stripper, version bump)
```

---

## Reality check

This fork keeps upstream behaviour intact and adds layers on top, but be aware of the following — measured, not guessed:

- **Nothing here is verified against a live WhatsApp server.** All 1.191 tests run against mocked sockets and fixtures. Terms like "supported" below mean *implemented following the protocol*, not *confirmed accepted by WhatsApp*.
- Status helpers use the existing relay path (`isStatus`, `statusJidList`); whether the server accepts a status reaction in this shape is **unverified**.
- Rich message rendering (tables, code, citations) depends on the recipient's WhatsApp client; the payload is correct, the visual output is not guaranteed.
- Sticker pack cards are rendered by WhatsApp clients from `stickerPackMessage`; the helper validates limits but cannot guarantee the card layout.
- Code block messages are plain triple-backtick text — there is no HTML or coloured highlighting in the WhatsApp protocol.
- Username → phone number mapping does not exist in the protocol; only server-returned `jid` / `lid` are exposed.
- Interop to non-WhatsApp networks is not implemented — only an adapter registry exists.
- `blockContact` needs a LID mapping (or an already-LID JID); otherwise the underlying `updateBlockStatus` throws instead of silently failing.
- Deleting a message never claims remote deletion unless the revoke request actually succeeded.
- Anti-bug is **defensive only**: it detects and optionally replies, it never generates malformed payloads or exploits.

---

## Credits & license

- MIT licensed. Based on [WhiskeySockets/Baileys](https://github.com/WhiskeySockets/Baileys) (MIT) — thanks to the original authors and to [@itsliaaa/baileys](https://github.com/itsliaaa/baileys) for parts of the sticker/rich-message implementation this fork ports.
- Fork maintained by **@bilzxdev2k26**.
- Not affiliated with, endorsed by, or connected to WhatsApp or Meta. "WhatsApp" and related marks belong to their respective owners.
- Use responsibly: no spam, no bulk unsolicited messaging, no stalkerware. You are responsible for complying with WhatsApp's Terms of Service.
