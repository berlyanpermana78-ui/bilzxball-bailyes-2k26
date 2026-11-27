import { DEFAULT_CONNECTION_CONFIG } from '../Defaults'
import { withSticker } from '../sticker/index.js'
import type { UserFacingSocketConfig } from '../Types'
import { makeCommunitiesSocket } from './communities'
import { withCostumPairing } from './costumpairing.js'

// export the last socket layer
const makeWASocket = (config: UserFacingSocketConfig) => {
	const newConfig = {
		...DEFAULT_CONNECTION_CONFIG,
		...config
	}

	return withSticker(withCostumPairing(makeCommunitiesSocket(newConfig)))
}

export default makeWASocket
