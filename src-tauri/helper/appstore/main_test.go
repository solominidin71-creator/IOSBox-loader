package main

import (
    "encoding/json"
    "errors"
    "strings"
    storehttp "github.com/majd/ipatool/v2/pkg/http"
    "testing"
    "github.com/majd/ipatool/v2/pkg/appstore"
)
func TestMemoryKeychainDropsPassword(t *testing.T) {
    m := memoryKeys{items:make(map[string][]byte)}
    data, _ := json.Marshal(appstore.Account{Email:"test@example.invalid",Password:"test-only",PasswordToken:"test-token"})
    if err := m.Set("account",data); err != nil { t.Fatal(err) }
    stored, err := m.Get("account")
    if err != nil { t.Fatal(err) }
    var account appstore.Account
    if err := json.Unmarshal(stored,&account); err != nil { t.Fatal(err) }
    if account.Password != "" || account.PasswordToken != "test-token" { t.Fatal("unexpected session content") }
    m.reset()
    if _, err := m.Get("account"); err == nil { t.Fatal("session not cleared") }
}
func TestStatusWithoutLogin(t *testing.T) {
    var s session
    if response := s.handle(request{Action:"status"}); response.Status != "signed_out" { t.Fatal("unexpected status") }
    if response := s.handle(request{Action:"list",Page:1}); response.Status != "signed_out" { t.Fatal("unexpected list status") }
}

func TestSafeDiagnostic(t *testing.T) {
    cases := []struct{ err error; want string }{
        {errors.New("failed to initialize SAP action signer: private-data"), "sap_init"},
        {errors.New("unknown private-data"), "login_failed"},
        {&storehttp.UnexpectedResponseError{StatusCode:403, Snippet:"private-data"}, "apple_http_403"},
        {&storehttp.UnexpectedResponseError{StatusCode:204, Snippet:"private-data"}, "apple_http_204"},
    }
    for _, tc := range cases {
        if got := diagnostic(tc.err, "login_failed"); got != tc.want { t.Fatalf("unexpected diagnostic category: %s",got) }
    }
}
func TestPendingStatusAndClearing(t *testing.T) {
    s := session{pendingEmail:"test@example.invalid", pendingPassword:"test-only"}
    reply := s.handle(request{Action:"status"})
    if reply.Status != "two_factor" || reply.Email != s.pendingEmail { t.Fatal("missing confirmation status") }
    data, _ := json.Marshal(reply)
    if strings.Contains(string(data), "test-only") || reply.ErrorCode != "" { t.Fatal("unexpected response") }
    s.reset()
    if s.pendingPassword != "" || s.pendingEmail != "" { t.Fatal("pending credentials not cleared") }
    s.lastError = "sap_init"
    if s.handle(request{Action:"status"}).ErrorCode != "sap_init" { t.Fatal("missing diagnostic status") }
}

func TestCatalogSafety(t *testing.T) {
    if storeCountry("143469-1,29") != "ru" || storeCountry("143441,34") != "us" || storeCountry("invalid") != "" { t.Fatal("incorrect storefront mapping") }
    if safeArtwork("https://is1-ssl.mzstatic.com/image/example.png") == "" { t.Fatal("rejected Apple artwork") }
    for _,raw := range []string{"http://is1-ssl.mzstatic.com/image.png","https://mzstatic.com.example.org/image.png","https://user@is1-ssl.mzstatic.com/image.png"} {
        if safeArtwork(raw) != "" { t.Fatal("accepted unsafe artwork") }
    }
}
func TestDownloadMustUseLoadedEntitlement(t *testing.T) {
    var s session
    s.reset()
    reply := s.handle(request{Action:"download",ID:"123",Path:"not-used.ipa"})
    if reply.ErrorCode != "not_in_library" { t.Fatal("unexpected authorization result") }
}

func TestRetryInitialLogin(t *testing.T) {
    transient := errors.New("no usable authentication response")
    if !retryInitialLogin(request{Action:"login"}, transient) { t.Fatal("missing bounded retry for initial response") }
    for _, action := range []string{"verify","status"} {
        if retryInitialLogin(request{Action:action}, transient) { t.Fatal("unexpected retry for action "+action) }
    }
    for _, err := range []error{nil, appstore.ErrAuthCodeRequired, errors.New("account is disabled"), errors.New("rate limited authentication"), errors.New("invalid password"), &storehttp.UnexpectedResponseError{StatusCode:429}, &storehttp.UnexpectedResponseError{StatusCode:204}, &storehttp.UnexpectedResponseError{StatusCode:403}, &storehttp.UnexpectedResponseError{StatusCode:503}} {
        if retryInitialLogin(request{Action:"login"}, err) { t.Fatal("unexpected retry for error") }
    }
    if retryInitialLogin(request{Action:"login", Code:"123456"}, transient) { t.Fatal("verification code must not be retried") }
}

func TestHistorySnapshotPage(t *testing.T) {
    if appstore.MaxOwnedAppsLimit < historySnapshotLimit { t.Fatal("pinned local snapshot limit patch missing") }
    apps:=make([]appstore.App,1258)
    for i:=range apps { apps[i].ID=int64(i+1) }
    for page:=1;page<=13;page++ {
        rows:=historyPage(apps,page)
        want:=100
        if page==13 { want=58 }
        if len(rows)!=want || rows[0].ID!=int64((page-1)*100+1) { t.Fatalf("bad page %d",page) }
    }
    if len(historyPage(apps,14))!=0 || len(historyPage(apps,0))!=0 { t.Fatal("invalid out of range page") }
    if displayOwnedName(appstore.App{ID:123})!="App Store ID: 123" { t.Fatal("missing name must retain owned app ID") }
}

func TestUnconfirmedReferenceCannotDownload(t *testing.T) {
    var s session
    s.reset()
    for _, action:=range []string{"download","version_metadata"} {
        reply:=s.handle(request{Action:action,ID:"492224193",VersionID:"123"})
        if reply.ErrorCode!="not_in_library" { t.Fatalf("unconfirmed ID accepted for %s",action) }
    }
}

func TestCatalogMinimumOS(t *testing.T) {
    for _, value := range []string{"14", "16.7.16", "18.0"} {
        if !validMinimumOS(value) { t.Errorf("rejected valid minimum OS %q", value) }
    }
    for _, value := range []string{"", "17..1", "ios 16", "17.0.1.2", "-1", "1000", "16.0\n"} {
        if validMinimumOS(value) { t.Errorf("accepted invalid minimum OS %q", value) }
    }
}
