package expo.modules.observe

// JVM unit tests of the production native gate; no Observe mock or Android device required.
fun main() {
  var nowMs = 100L
  val gate = LaunchConsentGate { nowMs }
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
  check(!gate.accepts(sendingGeneration, 90L)) { "lateWriteBeforeConsent" }
  check(!gate.accepts(sendingGeneration, 100L)) { "ambiguousConsentMillisecond" }
  check(gate.accepts(sendingGeneration, 101L)) { "newObservationAfterConsent" }
  gate.configure(false)
  nowMs = 200L
  check(!gate.canSend()) { "refusalClosesImmediately" }
  gate.configure(true)
  gate.didDiscard(beforeDiscard)
  check(!gate.canSend()) { "staleDiscardCannotOpenNewConfirmation" }
  gate.pendingDiscard()?.let(gate::didDiscard)
  check(gate.canSend()) { "newConfirmationRequiresNewDiscard" }
  check(!gate.canSend(sendingGeneration)) { "oldDispatchCannotResumeAfterNewConfirmation" }
  val reconfirmed = checkNotNull(gate.sendGeneration())
  check(!gate.accepts(reconfirmed, 150L)) { "lateWriteDuringRefusal" }
  check(!gate.accepts(sendingGeneration, 201L)) { "earlierGeneration" }
  check(gate.accepts(reconfirmed, 201L)) { "newObservationAfterReconfirmation" }
  gate.discardFailed()
  gate.configure(true)
  gate.pendingDiscard()?.let(gate::didDiscard)
  check(!gate.canSend()) { "discardFailureClosesForRestOfLaunch" }
  val restored = LaunchConsentGate { 300L }
  restored.configure(false)
  restored.configure(true, restoredFromMs = 200L)
  restored.pendingDiscard()?.let(restored::didDiscard)
  val current = checkNotNull(restored.sendGeneration())
  check(!restored.accepts(current, 199L)) { "previousProcess" }
  check(restored.accepts(current, 250L)) { "startupBeforeSavedPreferenceLoaded" }
  restored.configure(false)
  restored.configure(true)
  restored.pendingDiscard()?.let(restored::didDiscard)
  check(!restored.accepts(checkNotNull(restored.sendGeneration()), 250L)) {
    "restoreDoesNotSurviveRevocation"
  }
  check(!LaunchConsentGate().canSend()) { "restartNeverRetainsConsent" }
  println(
    "PASS nativeStartsClosed, confirmationWaitsForDiscard, opensOnlyAfterDiscard, " +
      "staleDiscardCannotOpenNewConfirmation, discardFailureClosesForRestOfLaunch, " +
      "restartNeverRetainsConsent"
  )
}
