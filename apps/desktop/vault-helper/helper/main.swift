import Foundation


signal(SIGPIPE, SIG_IGN)
// No memory of this process on the disk after a crash.
var none = rlimit(rlim_cur: 0, rlim_max: 0)
setrlimit(RLIMIT_CORE, &none)

switch VaultMode.from(Array(CommandLine.arguments.dropFirst())) {
case .window: exit(VaultApp.window())
case .wipe: exit(VaultApp.wipe())
case .browser:
    let group = AgentApp.accessGroup()
    exit(AgentApp.run(input: 0, output: 1, start: { VaultApp.start(VaultKeychain(accessGroup: group, owner: $0)) }) { owner in
        VaultApp.items(VaultKeychain(accessGroup: group, owner: owner))
    })
case nil: exit(1)
}
