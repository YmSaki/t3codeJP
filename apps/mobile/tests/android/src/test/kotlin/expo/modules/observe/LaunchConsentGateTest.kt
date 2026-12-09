package expo.modules.observe

// JVM unit tests of the production native gate; no Observe mock or Android device required.
fun main() {
  val gate = LaunchConsentGate()
  check(!gate.canSend()) { "nativeStartsClosed" }
  gate.pendingDiscard()?.let(gate::didDiscard)
  check(!gate.canSend()) { "discardAloneCannotConfirmConsent" }
  gate.configure(true)
  check(!gate.canSend()) { "confirmationWaitsForDiscard" }
  val beforeDiscard = checkNotNull(gate.pendingDiscard())
  // A retry deadline is deliberately outside this gate: disposal remains required.
  gate.didDiscard(beforeDiscard)
  check(gate.canSend()) { "opensOnlyAfterDiscard" }
  val sendingGeneration = checkNotNull(gate.sendGeneration())
  gate.configure(false)
  check(!gate.canSend()) { "refusalClosesImmediately" }
  gate.configure(true)
  gate.didDiscard(beforeDiscard)
  check(!gate.canSend()) { "staleDiscardCannotOpenNewConfirmation" }
  gate.pendingDiscard()?.let(gate::didDiscard)
  check(gate.canSend()) { "newConfirmationRequiresNewDiscard" }
  check(!gate.canSend(sendingGeneration)) { "oldDispatchCannotResumeAfterNewConfirmation" }
  gate.discardFailed()
  gate.configure(true)
  gate.pendingDiscard()?.let(gate::didDiscard)
  check(!gate.canSend()) { "discardFailureClosesForRestOfLaunch" }
  check(!LaunchConsentGate().canSend()) { "restartNeverRetainsConsent" }
  println(
    "PASS nativeStartsClosed, confirmationWaitsForDiscard, opensOnlyAfterDiscard, " +
      "staleDiscardCannotOpenNewConfirmation, discardFailureClosesForRestOfLaunch, " +
      "restartNeverRetainsConsent"
  )
}
