import './WirelessMenu.css'

import { type JSX, useEffect, useId, useRef, useState } from 'react'

import {
	connectWireless,
	type DeviceView,
	disconnectWireless,
	isAddressSerial,
	isEmulator,
	isWireless,
	pairWireless,
	switchToWifi,
	type WirelessDevice,
	type WirelessView,
} from '../lib/ipc'
import { useWireless } from '../state/wireless'
import { Icon } from './Icon'

interface Status {
	tone: 'ok' | 'wait' | 'bad'
	text: string
}

interface WirelessMenuProps {
	devices: DeviceView[]
	onOpen: (serial: string) => void
}

export const WirelessMenu = ({
	devices,
	onOpen,
}: WirelessMenuProps): JSX.Element => {
	const [open, setOpen] = useState(false)
	const [alignRight, setAlignRight] = useState(false)
	const rootRef = useRef<HTMLDivElement>(null)
	const wireless = useWireless()
	const found = wireless.devices.filter((d) => d.connected === null).length

	useEffect(() => {
		if (!open) return
		const onPointerDown = (e: PointerEvent): void => {
			const root = rootRef.current
			if (root && e.target instanceof Node && !root.contains(e.target)) {
				setOpen(false)
			}
		}
		const onKeyDown = (e: KeyboardEvent): void => {
			if (e.key === 'Escape') setOpen(false)
		}
		window.addEventListener('pointerdown', onPointerDown)
		window.addEventListener('keydown', onKeyDown)
		return (): void => {
			window.removeEventListener('pointerdown', onPointerDown)
			window.removeEventListener('keydown', onKeyDown)
		}
	}, [open])

	const openTab = (serial: string): void => {
		onOpen(serial)
		setOpen(false)
	}

	return (
		<div className='wifi-menu' ref={rootRef}>
			<button
				type='button'
				aria-haspopup='dialog'
				aria-expanded={open}
				title='Find and connect devices over Wi-Fi'
				onClick={(e) => {
					const { left } = e.currentTarget.getBoundingClientRect()
					setAlignRight(left > window.innerWidth / 2)
					setOpen((shown) => !shown)
				}}
			>
				<Icon name='wifi' />
				Wi-Fi
				{found > 0 && (
					<span
						className='wifi-count'
						title={`${found} found on the network, not connected`}
					>
						{found}
					</span>
				)}
			</button>
			{open && (
				<WirelessPanel
					devices={devices}
					wireless={wireless}
					alignRight={alignRight}
					onOpen={openTab}
				/>
			)}
		</div>
	)
}

const dotClass = (connected: boolean, tab: DeviceView | undefined): string => {
	if (!connected) return 'dot'
	return tab?.state === 'device' ? 'dot ok' : 'dot wait'
}

const stateNote = (tab: DeviceView | undefined): string | null => {
	if (!tab || tab.state === 'device') return null
	if (tab.state === 'unauthorized') return 'accept the debugging prompt on it'
	return tab.state
}

const describe = (
	device: WirelessDevice,
	tab: DeviceView | undefined,
): string =>
	[
		device.address ?? device.pairAddress,
		stateNote(tab),
		device.connected === null && device.pairAddress
			? 'pairing code on screen'
			: null,
		device.secure ? 'Wireless debugging' : 'adb over TCP',
		device.auto && !device.secure ? 'reconnects automatically' : null,
	]
		.filter((part): part is string => part !== null)
		.join(' · ')

interface WirelessPanelProps {
	devices: DeviceView[]
	wireless: WirelessView
	alignRight: boolean
	onOpen: (serial: string) => void
}

const WirelessPanel = ({
	devices,
	wireless,
	alignRight,
	onOpen,
}: WirelessPanelProps): JSX.Element => {
	const [busy, setBusy] = useState(false)
	const [status, setStatus] = useState<Status | null>(null)
	const [pairingId, setPairingId] = useState<string | null>(null)
	const [manualPair, setManualPair] = useState(false)
	const [code, setCode] = useState('')
	const [address, setAddress] = useState('')
	const [pairAddress, setPairAddress] = useState('')
	const titleId = useId()

	const onWifi = new Set(
		wireless.devices
			.filter((d) => d.connected !== null)
			.map((d) => d.serial),
	)
	const usb = devices.filter(
		(d) =>
			d.state === 'device' &&
			!d.gone &&
			!isEmulator(d.serial) &&
			!isWireless(d.serial) &&
			!onWifi.has(d.serial),
	)
	const codeReady = code.length === 6

	const run = (
		pending: string,
		action: () => Promise<string | null>,
		done: (serial: string | null) => string,
	): void => {
		setBusy(true)
		setStatus({ tone: 'wait', text: pending })
		action()
			.then((serial) => {
				setStatus({ tone: 'ok', text: done(serial) })
				if (serial) onOpen(serial)
			})
			.catch((e: unknown) => setStatus({ tone: 'bad', text: String(e) }))
			.finally(() => setBusy(false))
	}

	const connect = (target: string): void =>
		run(
			`Connecting to ${target}…`,
			() => connectWireless(target),
			(serial) => `Connected ${serial ?? target}.`,
		)

	const disconnect = (serial: string): void =>
		run(
			`Disconnecting ${serial}…`,
			() => disconnectWireless(serial).then(() => null),
			() => `Disconnected ${serial}. It won't reconnect on its own.`,
		)

	const pair = (target: string): void =>
		run(
			`Pairing with ${target}…`,
			() => pairWireless(target, code),
			(serial) =>
				serial
					? 'Paired and connected.'
					: 'Paired. The device connects as soon as adb sees it on the network.',
		)

	const toWifi = (device: DeviceView): void =>
		run(
			`Switching ${device.name} to Wi-Fi; adb on the device restarts…`,
			() => switchToWifi(device.serial),
			(serial) =>
				`${device.name} is on Wi-Fi at ${serial ?? 'its address'}. You can unplug the cable.`,
		)

	const startPair = (id: string | null): void => {
		setPairingId(id)
		setManualPair(id === null)
		setCode('')
	}

	const codeInput = (
		<input
			className='wifi-input wifi-code'
			value={code}
			placeholder='Code'
			aria-label='Pairing code'
			inputMode='numeric'
			autoComplete='off'
			maxLength={6}
			autoFocus
			onChange={(e) => setCode(e.target.value.replace(/\D/g, ''))}
		/>
	)

	return (
		<div
			className={alignRight ? 'wifi-popover align-right' : 'wifi-popover'}
			role='dialog'
			aria-labelledby={titleId}
		>
			<header className='wifi-head'>
				<h2 id={titleId}>Wi-Fi devices</h2>
				<span className='wifi-scan'>
					{wireless.discovery
						? 'Looking on this network…'
						: 'Network search is off in adb'}
				</span>
			</header>

			{wireless.devices.length === 0 ? (
				<p className='wifi-empty'>
					Nothing found yet. Turn on Wireless debugging in the
					device&apos;s Developer options, or switch a USB device to
					Wi-Fi below.
				</p>
			) : (
				<ul className='wifi-list'>
					{wireless.devices.map((device) => {
						const {
							connected,
							address: target,
							pairAddress: pairAt,
						} = device
						const tab = devices.find((d) => d.serial === connected)
						return (
							<li key={device.id} className='wifi-row'>
								<span
									className={dotClass(
										connected !== null,
										tab,
									)}
								/>
								<span className='wifi-info'>
									<span className='wifi-name'>
										{device.name}
									</span>
									<span className='wifi-meta'>
										{describe(device, tab)}
									</span>
								</span>
								<span className='wifi-actions'>
									{connected !== null && (
										<>
											<button
												type='button'
												onClick={() =>
													onOpen(connected)
												}
											>
												Open
											</button>
											{isAddressSerial(connected) && (
												<button
													type='button'
													disabled={busy}
													onClick={() =>
														disconnect(connected)
													}
												>
													Disconnect
												</button>
											)}
										</>
									)}
									{connected === null && pairAt !== null && (
										<button
											type='button'
											disabled={busy}
											onClick={() => startPair(device.id)}
										>
											Pair
										</button>
									)}
									{connected === null && target !== null && (
										<button
											type='button'
											className='primary'
											disabled={busy}
											onClick={() => connect(target)}
										>
											Connect
										</button>
									)}
								</span>
								{pairingId === device.id &&
									connected === null &&
									pairAt !== null && (
										<form
											className='wifi-form wifi-pair'
											onSubmit={(e) => {
												e.preventDefault()
												pair(pairAt)
											}}
										>
											<span className='wifi-note'>
												Enter the code from &quot;Pair
												device with pairing code&quot;
												on the device.
											</span>
											{codeInput}
											<button
												type='submit'
												className='primary'
												disabled={busy || !codeReady}
											>
												Pair
											</button>
										</form>
									)}
							</li>
						)
					})}
				</ul>
			)}

			{usb.length > 0 && (
				<section className='wifi-section'>
					<h3>Switch a USB device to Wi-Fi</h3>
					<ul className='wifi-list'>
						{usb.map((device) => (
							<li key={device.serial} className='wifi-row'>
								<Icon name='phone' />
								<span className='wifi-info'>
									<span className='wifi-name'>
										{device.name}
									</span>
									<span className='wifi-meta'>
										{device.serial}
									</span>
								</span>
								<span className='wifi-actions'>
									<button
										type='button'
										disabled={busy}
										onClick={() => toWifi(device)}
									>
										Switch
									</button>
								</span>
							</li>
						))}
					</ul>
					<p className='wifi-note'>
						Restarts adb on the device in TCP mode (port 5555) and
						connects to it over Wi-Fi. TCP mode lasts until the
						device restarts.
					</p>
				</section>
			)}

			<section className='wifi-section'>
				<h3>Connect by address</h3>
				<form
					className='wifi-form'
					onSubmit={(e) => {
						e.preventDefault()
						if (address.trim()) connect(address.trim())
					}}
				>
					<input
						className='wifi-input'
						value={address}
						placeholder='192.168.1.20:5555'
						aria-label='Device IP address and port'
						spellCheck={false}
						autoComplete='off'
						onChange={(e) => setAddress(e.target.value)}
					/>
					<button type='submit' disabled={busy || !address.trim()}>
						Connect
					</button>
				</form>
				{manualPair ? (
					<form
						className='wifi-form'
						onSubmit={(e) => {
							e.preventDefault()
							pair(pairAddress.trim())
						}}
					>
						<input
							className='wifi-input'
							value={pairAddress}
							placeholder='IP:port from the pairing dialog'
							aria-label='Pairing IP address and port'
							spellCheck={false}
							autoComplete='off'
							onChange={(e) => setPairAddress(e.target.value)}
						/>
						{codeInput}
						<button
							type='submit'
							disabled={busy || !pairAddress.trim() || !codeReady}
						>
							Pair
						</button>
					</form>
				) : (
					<button
						type='button'
						className='wifi-link'
						onClick={() => startPair(null)}
					>
						Pair with a code by address…
					</button>
				)}
			</section>

			{status && (
				<p className={`wifi-status ${status.tone}`} role='status'>
					{status.text}
				</p>
			)}
		</div>
	)
}
