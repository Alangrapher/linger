import { defineMessages } from "@/i18n/messages";

/** Settings › Channels: chatting with Another Me from Messages on this Mac. */
export const desktopIMessageMessages = defineMessages("desktopIMessage", {
  label: "iMessage",
  subtitle: "Messages on this Mac",
  useIMessage: "Use iMessage",
  statusOff: "Off",
  statusAttention: "Needs attention",

  // Bridge state.
  connecting: "Connecting…",
  connected: "Connected",
  setupNeeded: "Setup needed",
  signedOut: "Sign in to Linger to use iMessage.",
  noAnotherMe: "Set up Another Me to use iMessage.",
  otherAccount:
    "Signed in to another account. Toggle iMessage off and on to switch.",
  unreachable: "Cannot reach Linger. Retrying…",

  // The person's own handles.
  handlesLabel: "Handles",
  handlesHint: "Only messages from these numbers or Apple IDs are read.",
  handlesEmptyHint: "Add phone numbers or Apple ID emails you message from.",
  handlesEmptyModal: "No handles added yet.",
  manage: "Manage",
  removeHandle: "Remove {handle}",
  handleInput: "Phone number or email",
  handlePlaceholder: "+1 415 555 0100 or name@icloud.com",
  add: "Add",
  invalidHandle: "Enter a phone number with country code (+…) or an email.",
  tooManyHandles: "At most 10 handles.",
  failed: "Something went wrong. Try again.",

  // Setup and permissions rows.
  setup: "Setup",
  component: "iMessage component",
  componentHint: "Local Messages bridge.",
  installed: "Installed",
  installing: "Installing…",
  notInstalled: "Not installed",
  downloadFailed: "Download failed. Check your network and retry.",
  checksumMismatch: "Download damaged. Retry.",
  extractFailed: "Could not unpack component. Retry.",
  executableMissing: "Download incomplete. Retry.",
  retry: "Retry",
  fullDisk: "Full Disk Access",
  allowed: "Allowed",
  messagesNotSetUp: "Open Messages on this Mac once, then check again.",
  fullDiskHint: "Lets Linger read your messages.",
  openSettings: "Open Settings",
  controlMessages: "Control Messages",
  automationDenied: "Turn on Messages for Linger under Automation.",
  automationHint: "Lets Linger send replies.",
  allow: "Allow",
  signedIn: "iMessage account",
  signedInYes: "Signed in",
  signedInYesHint: "Signed in via the Messages app.",
  notSignedIn: "Not signed in",
  signedInNo: "Sign in to iMessage in the Messages app.",
  signedInUnknown: "Checked once Linger can control Messages.",
  pending: "Pending",
});
