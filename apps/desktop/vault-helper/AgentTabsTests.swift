import Foundation

private var failures = 0
private func check(_ ok: Bool, _ name: String) {
    print(ok ? "✓ \(name)" : "✖ \(name)")
    if !ok { failures += 1 }
}

private let form = "https://login.example.test/"
private let home = "https://login.example.test/home"

/// One tab `A` on the login form, opened by `newTab`.
private func start() -> AgentTabs {
    var tabs = AgentTabs()
    _ = tabs.attached(target: "A", session: "SA", loader: "blank", url: "about:blank", ours: true)
    _ = tabs.navigated(target: "A", loader: "L1", url: form, opens: true)
    return tabs
}
/// The same, after a password was filled and answered.
private func filled() -> AgentTabs {
    var tabs = start()
    tabs.fillBegins(target: "A")
    _ = tabs.lock(target: "A", doc: 2)
    _ = tabs.fillEnds(target: "A")
    return tabs
}
private func locked(_ tabs: AgentTabs, _ target: String = "A") -> Bool { tabs.byTarget[target]?.locked ?? false }

@main
private struct AgentTabsTests {
    static func main() {
        // Numbers: one counter, from 1, for every document of every tab.
        var tabs = AgentTabs()
        check(tabs.attached(target: "A", session: "SA", loader: "b1", url: "about:blank", ours: true) == [.tab(id: "t1", doc: 1, locked: false, url: "about:blank", title: "")],
              "a new tab is told, with document 1")
        check(tabs.navigated(target: "A", loader: "L1", url: form, opens: true) == [.document(id: "t1", doc: 2, url: form, title: "")], "a new page gets the next number")
        _ = tabs.attached(target: "B", session: "SB", loader: "b2", url: "about:blank", ours: true)
        check(tabs.navigated(target: "A", loader: "L1", url: form, opens: false) == [.document(id: "t1", doc: 4, url: form, title: "")],
              "a reload or a page from the cache gets a new number, also with the same loader, and tabs share the counter")
        check(tabs.moved(target: "A", url: form + "#x") == [.tab(id: "t1", doc: 4, locked: false, url: form + "#x", title: "")], "a change of address inside the page keeps the number")
        check(tabs.titled(target: "A", url: home, title: "Home").isEmpty, "a title of a page the tab is not on yet is not told")
        check(tabs.titled(target: "A", url: form + "#x", title: "Sign in") == [.tab(id: "t1", doc: 4, locked: false, url: form + "#x", title: "Sign in")], "a title is told")
        check(tabs.closed(target: "B") == [.gone(id: "t2")] && tabs.closed(target: "B").isEmpty, "a closed tab is gone once")
        _ = tabs.browserEnded()
        check(tabs.attached(target: "C", session: "SC", loader: "b3", url: "about:blank", ours: true) == [.tab(id: "t3", doc: 5, locked: false, url: "about:blank", title: "")],
              "numbers go on after the browser was started again")

        // F-1: a tab that was locked once, beginning to go back.
        tabs = start()
        check(tabs.returns(target: "A").isEmpty && !locked(tabs), "a tab that was never locked may go back")
        tabs = filled()
        _ = tabs.navigated(target: "A", loader: "L2", url: home, opens: true)
        let reading = tabs.grant(.read, tabID: "t1")!
        check(tabs.returns(target: "A") == [.tab(id: "t1", doc: 3, locked: true, url: "", title: "")] && !tabs.holds(reading) && tabs.grant(.read, tabID: "t1") == nil,
              "a tab that was filled locks when it begins to go back, also for what is under way")
        check(tabs.returns(target: "A").isEmpty && locked(tabs), "it is told once, and stays locked when nothing comes of it")
        check(tabs.navigated(target: "A", loader: "L1", url: form, opens: false) == [.tab(id: "t1", doc: 4, locked: true, url: "", title: "")], "the old page is told as locked, with its number")
        check(tabs.navigated(target: "A", loader: "L3", url: home, opens: true) == [.document(id: "t1", doc: 5, url: home, title: "")] && !locked(tabs), "a new page opens it again")
        check(!tabs.returns(target: "A").isEmpty, "that it was filled is not forgotten")
        _ = tabs.handBack()

        // F-2: a tab a page opened, or that was opened again.
        tabs = start()
        _ = tabs.attached(target: "R", session: "SR", loader: "", url: "about:blank", ours: false)
        check(!locked(tabs, "R") && tabs.navigated(target: "R", loader: "r", url: home, opens: false) == [.tab(id: "t2", doc: 4, locked: true, url: "", title: "")],
              "a tab that begins with an old page is locked, though no other is")
        _ = tabs.attached(target: "Q", session: "SQ", loader: "", url: "about:blank", ours: false)
        _ = tabs.returns(target: "Q")
        check(locked(tabs, "Q"), "also while that page is on its way")
        tabs = start()
        _ = tabs.attached(target: "W", session: "SW", loader: "", url: "about:blank", ours: false)
        _ = tabs.navigated(target: "W", loader: "w", url: home, opens: true)
        check(!locked(tabs, "W") && tabs.returns(target: "W").isEmpty, "a window a page opened with a new page is like any other")

        tabs = start()
        _ = tabs.attached(target: "V", session: "SV", loader: "", url: "about:blank", ours: false)
        check(!locked(tabs, "V") && [.read, .act, .items].allSatisfy { tabs.grant($0, tabID: "t2") == nil }, "a window that never got a page is not read")
        check(tabs.moved(target: "V", url: "about:blank#123456").isEmpty && tabs.titled(target: "V", url: "about:blank", title: "123456").isEmpty
              && tabs.relock().allSatisfy { !"\($0)".contains("123456") }, "nor are its address and title told")
        tabs = start()
        _ = tabs.attached(target: "V", session: "SV", loader: "", url: "about:blank", ours: false)
        check(tabs.grant(.navigate(home), tabID: "t2") != nil && tabs.grant(.close, tabID: "t2") != nil, "it can be sent to a web page and closed")
        _ = tabs.navigated(target: "V", loader: "v", url: home, opens: true)
        check(tabs.grant(.read, tabID: "t2") != nil && tabs.moved(target: "V", url: home + "#a").count == 1, "its first web page is read and told like any other")

        // What a locked tab takes (D-5).
        tabs = start()
        let before = tabs.grant(.read, tabID: "t1")!
        check(tabs.holds(before), "a read of an open tab stands")
        check(tabs.lock(target: "A", doc: 2) && !tabs.holds(before), "a read or a screenshot that began before the lock is dropped")
        check(tabs.grant(.read, tabID: "t1") == nil && tabs.grant(.act, tabID: "t1", doc: 2) == nil && tabs.grant(.items, tabID: "t1") == nil,
              "a locked tab takes no read, no typing and no list")
        check(tabs.grant(.click, tabID: "t1", doc: 2) != nil && tabs.grant(.fill, tabID: "t1", doc: 2) != nil && tabs.grant(.close, tabID: "t1") != nil
              && tabs.grant(.navigate(home), tabID: "t1") != nil, "a locked tab takes a click, a fill, another page and closing")
        check(tabs.grant(.navigate("about:blank"), tabID: "t1") == nil, "a locked tab does not go to about:blank")
        check(!start().byTarget["A"]!.locked && !{ var t = start(); return t.lock(target: "A", doc: 1) }(), "a lock for an older document fails")

        // E-12: the document it was meant for.
        tabs = start()
        check(tabs.grant(.click, tabID: "t1", doc: 2) != nil && tabs.grant(.click, tabID: "t1", doc: 1) == nil && tabs.grant(.act, tabID: "t1", doc: 3) == nil,
              "a click or typing for another document is refused")

        // What opens a locked tab (E-7, E-8).
        tabs = filled()
        check(tabs.moved(target: "A", url: form + "#2").isEmpty && locked(tabs) && tabs.byTarget["A"]?.doc == 2, "pushState and # do not open a locked tab")
        check(tabs.titled(target: "A", url: form + "#2", title: "secret").isEmpty, "a locked tab tells no title")
        check(tabs.navigated(target: "A", loader: "L1", url: form, opens: true).isEmpty && locked(tabs), "a late event of the filled document does not open the tab")
        check(tabs.navigated(target: "A", loader: "E", url: "chrome-error://chromewebdata/", opens: true).isEmpty && locked(tabs), "an error page does not open the tab")
        check(tabs.navigated(target: "A", loader: "F", url: "about:blank", opens: true).isEmpty && tabs.navigated(target: "A", loader: "G", url: "blob:https://login.example.test/1", opens: true).isEmpty
              && locked(tabs), "about:blank and blob: do not open the tab")
        check(tabs.navigated(target: "A", loader: "H", url: home, opens: false).isEmpty && locked(tabs), "back, forward, reload and an unknown kind do not open the tab")
        check(tabs.byTarget["A"]?.doc == 7 && tabs.grant(.click, tabID: "t1", doc: 2) == nil, "a page that opens nothing still gets a new number")
        check(tabs.navigated(target: "A", loader: "L2", url: home, opens: true) == [.document(id: "t1", doc: 8, url: home, title: "")] && !locked(tabs), "a new web page opens the tab")

        // After it opened: going back locks it again.
        check(tabs.navigated(target: "A", loader: "L1", url: form, opens: false) == [.tab(id: "t1", doc: 9, locked: true, url: "", title: "")] && locked(tabs)
              && tabs.grant(.read, tabID: "t1") == nil, "a tab that was filled once locks again when it goes back")
        tabs = start()
        check(tabs.navigated(target: "A", loader: "L0", url: home, opens: false).count == 1 && !locked(tabs), "a tab that was never filled goes back without a lock")

        // A page without a site of its own: nobody can tell whose text it is.
        for (url, name) in [("about:blank", "an emptied page locks a tab that was never filled"), ("blob:null/750d99e7-20f1-40d3-98f6-0ae0d131c961", "a page made in a sandbox locks a tab that was never filled")] {
            tabs = start()
            check(tabs.navigated(target: "A", loader: "N", url: url, opens: true).map(\.object).allSatisfy { $0["locked"] as? Bool == true && $0["url"] as? String == "" } && locked(tabs)
                  && tabs.grant(.read, tabID: "t1") == nil, name)
            check(tabs.grant(.navigate(home), tabID: "t1") != nil && tabs.navigated(target: "A", loader: "O", url: home, opens: true).count == 1 && !locked(tabs), "and a web page opens it again")
        }
        tabs = start()
        check(tabs.navigated(target: "A", loader: "N", url: "blob:https://login.example.test/1", opens: true).count == 1 && !locked(tabs), "a blob: page of a site stays open: it is compared")

        // A document during a fill waits for the answer, its number does not (E-7).
        tabs = start()
        tabs.fillBegins(target: "A")
        _ = tabs.lock(target: "A", doc: 2)
        check(tabs.navigated(target: "A", loader: "L2", url: home, opens: true).isEmpty && locked(tabs) && tabs.byTarget["A"]?.doc == 3, "a document during a fill is held back")
        check(tabs.fillEnds(target: "A") == [.document(id: "t1", doc: 3, url: home, title: "")] && !locked(tabs), "and told after the fill was answered")
        check(tabs.titled(target: "A", url: home, title: "Home") == [.tab(id: "t1", doc: 3, locked: false, url: home, title: "Home")], "a title after a fill is told at once")
        tabs.fillBegins(target: "A")
        check(tabs.titled(target: "A", url: home, title: "Home (1)").isEmpty && tabs.moved(target: "A", url: home + "#2").isEmpty, "a title and an address during a fill are held back")
        check(tabs.fillEnds(target: "A") == [.tab(id: "t1", doc: 3, locked: false, url: home + "#2", title: "Home (1)")], "and told after the fill was answered")
        tabs.fillBegins(target: "A")
        check(tabs.fillEnds(target: "A").isEmpty, "only once")
        tabs = start()
        tabs.fillBegins(target: "A")
        _ = tabs.lock(target: "A", doc: 2)
        _ = tabs.titled(target: "A", url: form, title: "Old")
        _ = tabs.navigated(target: "A", loader: "L2", url: home, opens: true)
        _ = tabs.titled(target: "A", url: home, title: "New")
        check(tabs.fillEnds(target: "A") == [.document(id: "t1", doc: 3, url: home, title: ""), .tab(id: "t1", doc: 3, locked: false, url: home, title: "New")], "after the page it belongs to")
        tabs = filled()
        tabs.fillBegins(target: "A")
        _ = tabs.titled(target: "A", url: form, title: "pw")
        check(tabs.fillEnds(target: "A").isEmpty && locked(tabs), "the title of a locked tab stays untold")
        tabs = filled()
        tabs.fillBegins(target: "A")
        check(tabs.fillEnds(target: "A").isEmpty && locked(tabs), "filling a user name does not open a locked tab")

        // E-6: a tab nobody asked for.
        tabs = filled()
        check(tabs.attached(target: "P", session: "SP", loader: "x", url: "about:blank", ours: false) == [.tab(id: "t2", doc: 3, locked: true, url: "", title: "")],
              "a tab a page opened starts locked while another is locked")
        check(tabs.attached(target: "N", session: "SN", loader: "y", url: "about:blank", ours: true) == [.tab(id: "t3", doc: 4, locked: false, url: "about:blank", title: "")],
              "a tab from newTab starts open")
        tabs = start()
        _ = tabs.attached(target: "P", session: "SP", loader: "x", url: "about:blank", ours: false)
        check(!locked(tabs, "P"), "a tab a page opened starts open when none is locked")
        // E-5
        check(tabs.relock() == [.tab(id: "t1", doc: 2, locked: true, url: "", title: ""), .tab(id: "t2", doc: 3, locked: true, url: "", title: "")], "open locks the tabs that are already there")

        // D-7: stopped until a person gives it back (E-10).
        tabs = start()
        check(tabs.stop() == [.lockAll] && tabs.stop().isEmpty, "a stop is told once, as lock_all")
        check(tabs.grant(.click, tabID: "t1", doc: 2) == nil && tabs.grant(.navigate(home), tabID: "t1") == nil && tabs.grant(.fill, tabID: "t1", doc: 2) == nil
              && tabs.grant(.items, tabID: "t1") == nil && tabs.grant(.close, tabID: "t1") != nil, "stopped: only closing a tab is left")
        check(tabs.navigated(target: "A", loader: "L2", url: home, opens: true).isEmpty && locked(tabs) && tabs.relock().isEmpty, "stopped: a new page or open changes nothing")
        check(tabs.browserEnded() == [.gone(id: "t1")] && tabs.stopped, "stopped stays after the browser ended")

        // A person's turn (D-6, E-9).
        tabs = start()
        let early = tabs.grant(.read, tabID: "t1")!
        tabs.takeOver()
        check(!tabs.holds(early) && tabs.grant(.read, tabID: "t1") == nil && tabs.grant(.close, tabID: "t1") == nil && tabs.grant(.click, tabID: "t1", doc: 2) == nil,
              "nothing goes through while a person uses the browser")
        check(tabs.navigated(target: "A", loader: "L2", url: home, opens: true).isEmpty
              && tabs.attached(target: "B", session: "SB", loader: "z", url: home, ours: false).isEmpty, "nothing is told while a person uses the browser")
        check(tabs.handBack() == [.gone(id: "t1"), .tab(id: "t3", doc: 3, locked: true, url: "", title: ""), .tab(id: "t4", doc: 4, locked: true, url: "", title: ""), .lockAll],
              "given back: old names gone, every tab locked under a new one, then lock_all")
        check(tabs.grant(.click, tabID: "t1", doc: 3) == nil && tabs.grant(.click, tabID: "t3", doc: 3) != nil, "the old name is refused after it was given back")
        check(tabs.navigated(target: "A", loader: "L2", url: home, opens: true).isEmpty && locked(tabs), "the page from the person's turn does not open the tab")
        check(tabs.navigated(target: "A", loader: "L3", url: home, opens: true).count == 1 && !locked(tabs), "the next page does")
        // The same while a fill is still under way: the page came before the tab was given back.
        tabs = start()
        tabs.fillBegins(target: "A")
        tabs.takeOver()
        _ = tabs.navigated(target: "A", loader: "L2", url: home, opens: true)
        _ = tabs.handBack()
        check(tabs.fillEnds(target: "A").isEmpty && locked(tabs), "a fill that ends after the tab was given back does not open it")
        check({ var t = start(); return t.handBack().isEmpty }(), "nothing to give back, nothing happens")
        if failures > 0 { print("✖ \(failures) check(s) failed"); exit(1) }
    }
}
