import Foundation


signal(SIGPIPE, SIG_IGN)
// No memory of this process on the disk after a crash.
var none = rlimit(rlim_cur: 0, rlim_max: 0)
setrlimit(RLIMIT_CORE, &none)

// The app's keys: a mode of its own, chosen by the one argument (`VaultMode`), and refused unless the signed app started it.
if VaultMode.from(Array(CommandLine.arguments.dropFirst())) == .keys {
    exit(KeysApp.run(input: 0, output: 1, isApp: VaultCaller.isApp(), accessGroup: AgentApp.accessGroup()))
}

exit(AgentApp.run(input: 0, output: 1, start: AgentLaunch.start) { owner in
    VaultKeychain(accessGroup: AgentApp.accessGroup(), owner: owner)
})
