import { createProcessOwnershipPlugin } from "./process-ownership.ts"
import { checkOwnershipVerification, scanOwned, stopItem } from "../process-ownership-scan.ts"

export default createProcessOwnershipPlugin({ scan: scanOwned, stop: stopItem, verify: checkOwnershipVerification })
