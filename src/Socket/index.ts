import { DEFAULT_CONNECTION_CONFIG } from '../Defaults'
import { withAudioSticker } from '../sticker/audio/index.js'
import type { UserFacingSocketConfig } from '../Types'
import { makeCommunitiesSocket } from './communities'
import { withCostumPairing } from './costumpairing.js'

// export the last socket layer
const makeWASocket = (config: UserFacingSocketConfig) => {
	const newConfig = {
		...DEFAULT_CONNECTION_CONFIG,
		...config
	}

	return withAudioSticker(withCostumPairing(makeCommunitiesSocket(newConfig)))
}

export default makeWASocket
