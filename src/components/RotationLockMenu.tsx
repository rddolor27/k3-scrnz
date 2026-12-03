import { type JSX, useRef, useState } from 'react'

import { type RotationLock, setRotationLock } from '../lib/ipc'
import { warn } from '../lib/log'
import type { ShowNote } from '../state/note'
import { ContextMenu, type MenuEntry } from './ContextMenu'
import { Icon } from './Icon'

const MENU_GAP_PX = 4
const BUSY_TEXT: Record<RotationLock, string> = {
	portrait: 'Locking in portrait…',
	landscape: 'Locking in landscape…',
	auto: 'Turning on auto-rotate…',
}

interface RotationLockMenuProps {
	serial: string
	showNote: ShowNote
}

export const RotationLockMenu = ({
	serial,
	showNote,
}: RotationLockMenuProps): JSX.Element => {
	const [menu, setMenu] = useState<{ x: number; y: number } | null>(null)
	const [busy, setBusy] = useState(false)
	const buttonRef = useRef<HTMLButtonElement>(null)

	const apply = (lock: RotationLock): void => {
		setBusy(true)
		showNote(BUSY_TEXT[lock], { busy: true })
		setRotationLock(serial, lock)
			.then((message) => showNote(message))
			.catch((e: unknown) => {
				void warn(`rotation lock on ${serial} failed: ${String(e)}`)
				showNote(`Rotation lock failed: ${String(e)}`, { error: true })
			})
			.finally(() => setBusy(false))
	}

	const items: MenuEntry[] = [
		{
			label: 'Lock in portrait',
			icon: 'phone',
			hint: 'Keep the device in portrait, even in apps that ask for landscape. It stays locked after a reboot.',
			disabled: busy,
			onSelect: () => apply('portrait'),
		},
		{
			label: 'Lock in landscape',
			icon: 'phoneLandscape',
			hint: 'Keep the device in landscape, even in apps that ask for portrait. It stays locked after a reboot.',
			disabled: busy,
			onSelect: () => apply('landscape'),
		},
		'separator',
		{
			label: 'Auto-rotate',
			icon: 'rotate',
			hint: 'Unlock: the rotation sensor and apps decide the orientation again',
			disabled: busy,
			onSelect: () => apply('auto'),
		},
	]

	return (
		<>
			<button
				ref={buttonRef}
				className='icon-button'
				title='Rotation lock: keep the device in portrait or landscape'
				aria-label='Rotation lock'
				aria-haspopup='menu'
				aria-expanded={menu !== null}
				onClick={(e) => {
					const box = e.currentTarget.getBoundingClientRect()
					setMenu((open) =>
						open
							? null
							: { x: box.left, y: box.bottom + MENU_GAP_PX },
					)
				}}
			>
				<Icon name='rotationLock' />
			</button>
			{menu && (
				<ContextMenu
					x={menu.x}
					y={menu.y}
					label='Rotation lock'
					items={items}
					anchorRef={buttonRef}
					onClose={() => setMenu(null)}
				/>
			)}
		</>
	)
}
