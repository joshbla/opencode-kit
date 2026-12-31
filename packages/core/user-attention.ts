// Per-directory lookups over the user-attention slots in `core/capabilities.ts`, which holds every registration.
import { isAwayProvider, sendPageProvider, sendUserPage, type IsAway, type SendPage } from "./capabilities.ts"

export { provideIsAway, provideSendPage } from "./capabilities.ts"
export type { IsAway, SendPage }

export const isAway = (directory: string): IsAway | undefined => isAwayProvider(directory)

/** The returned function asks again who can page, so it rejects with `UserPageUnavailableError` once the page plugin has unloaded. */
export const sendPage = (directory: string): SendPage | undefined =>
  sendPageProvider(directory) === undefined ? undefined : request => sendUserPage(directory, request)
