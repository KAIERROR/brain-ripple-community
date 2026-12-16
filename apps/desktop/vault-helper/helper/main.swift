import Foundation


signal(SIGPIPE, SIG_IGN)
// No memory of this process on the disk after a crash.
var none = rlimit(rlim_cur: 0, rlim_max: 0)
setrlimit(RLIMIT_CORE, &none)

exit(AgentApp.run(input: 0, output: 1, start: AgentLaunch.start) { setup in
    VaultKeychain(accessGroup: AgentApp.accessGroup(), userID: setup.userID, workspaceID: setup.workspaceID)
})
