import { createElapsedTimePlugin } from "./elapsed-time.ts"

export default createElapsedTimePlugin({ timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone })

export * from "./elapsed-time.ts"
