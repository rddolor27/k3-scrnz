import type { UnlistenFn } from '@tauri-apps/api/event'
import { useEffect, useState } from 'react'

import { getWireless, onWirelessChanged, type WirelessView } from '../lib/ipc'
import { error } from '../lib/log'

const EMPTY: WirelessView = { discovery: false, devices: [] }

// Subscribe first, then fetch: a snapshot never overwrites a newer event.
export const useWireless = (): WirelessView => {
	const [view, setView] = useState<WirelessView>(EMPTY)

	useEffect(() => {
		let live = true
		let gotEvent = false
		let unlisten: UnlistenFn | null = null

		const init = async (): Promise<void> => {
			const stop = await onWirelessChanged((next) => {
				gotEvent = true
				if (live) setView(next)
			})
			if (!live) {
				stop()
				return
			}
			unlisten = stop
			const snapshot = await getWireless()
			if (live && !gotEvent) setView(snapshot)
		}
		init().catch((e: unknown) => {
			void error(`Wi-Fi device list unavailable: ${String(e)}`)
		})

		return (): void => {
			live = false
			unlisten?.()
		}
	}, [])

	return view
}
