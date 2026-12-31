// iOSBox.ru Loader integration of the MIT-licensed ipatool library.
// The process receives only private JSON requests over stdin and emits sanitized replies.
// No Apple account data or cookies are written to disk by this bridge.
package main

import (
    "bufio"
    "encoding/json"
    "errors"
    "net/http/cookiejar"
    "os"
    "strconv"
    "strings"

    "github.com/majd/ipatool/v2/pkg/appstore"
    "github.com/majd/ipatool/v2/pkg/util/machine"
    "github.com/majd/ipatool/v2/pkg/util/operatingsystem"
    "golang.org/x/net/publicsuffix"
)

type memoryKeys struct { items map[string][]byte }
func (m *memoryKeys) Get(key string) ([]byte, error) {
    value, ok := m.items[key]
    if !ok { return nil, errors.New("no session") }
    return append([]byte(nil), value...), nil
}
func (m *memoryKeys) Set(key string, data []byte) error {
    // OwnedApps uses the session token, not the Apple ID password.
    if key == "account" {
        var account appstore.Account
        if err := json.Unmarshal(data, &account); err != nil { return err }
        account.Password = ""
        encoded, err := json.Marshal(account)
        if err != nil { return err }
        data = encoded
    }
    clear(m.items[key])
    m.items[key] = append([]byte(nil), data...)
    return nil
}
func (m *memoryKeys) Remove(key string) error {
    clear(m.items[key])
    delete(m.items, key)
    return nil
}
func (m *memoryKeys) reset() {
    for k := range m.items { _ = m.Remove(k) }
}

type memoryCookies struct { *cookiejar.Jar }
func (memoryCookies) Save() error { return nil }

type request struct {
    Action string `json:"action"`
    Email string `json:"email"`
    Password string `json:"password"`
    Code string `json:"code"`
    Page int `json:"page"`
}
type appRow struct {
    ID string `json:"id,omitempty"`
    BundleID string `json:"bundleId,omitempty"`
    Name string `json:"name"`
    Version string `json:"version,omitempty"`
    PurchaseDate string `json:"purchaseDate,omitempty"`
    Kind string `json:"kind,omitempty"`
}
type response struct {
    Bridge bool `json:"bridge"`
    Status string `json:"status"`
    Email string `json:"email,omitempty"`
    ErrorCode string `json:"errorCode,omitempty"`
    Apps []appRow `json:"apps,omitempty"`
    Page int `json:"page,omitempty"`
    Total int `json:"total,omitempty"`
    Count int `json:"count,omitempty"`
}
type session struct {
    keys *memoryKeys
    store appstore.AppStore
}
func (s *session) reset() {
    if s.keys != nil { s.keys.reset() }
    s.keys = &memoryKeys{items: make(map[string][]byte)}
    jar, _ := cookiejar.New(&cookiejar.Options{PublicSuffixList: publicsuffix.List})
    system := operatingsystem.New()
    s.store = appstore.NewAppStore(appstore.Args{
        Keychain: s.keys,
        CookieJar: memoryCookies{jar},
        OperatingSystem: system,
        Machine: machine.New(machine.Args{OS: system}),
    })
}
func (s *session) handle(req request) (out response) {
    // Do not return upstream errors, as they may contain request/response data.
    defer func(){ if recover() != nil { out = response{Status:"error", ErrorCode:"engine_error"} } }()
    switch req.Action {
    case "status":
        if s.store == nil { return response{Status:"signed_out"} }
        account, err := s.store.AccountInfo()
        if err != nil { return response{Status:"signed_out"} }
        return response{Status:"signed_in", Email:account.Account.Email}
    case "login":
        if len(req.Email) == 0 || len(req.Email) > 320 || len(req.Password) == 0 || len(req.Password) > 1024 || len(req.Code) > 10 {
            return response{Status:"error", ErrorCode:"invalid_input"}
        }
        if s.store == nil || req.Code == "" { s.reset() }
        result, err := s.store.Login(appstore.LoginInput{Email:req.Email, Password:req.Password, AuthCode:req.Code})
        if errors.Is(err, appstore.ErrAuthCodeRequired) { return response{Status:"two_factor"} }
        if err != nil { s.reset(); return response{Status:"error", ErrorCode:"login_failed"} }
        return response{Status:"signed_in", Email:result.Account.Email}
    case "list":
        if s.store == nil { return response{Status:"signed_out"} }
        if req.Page < 1 || req.Page > 200 { return response{Status:"error", ErrorCode:"invalid_input"} }
        account, err := s.store.AccountInfo()
        if err != nil { return response{Status:"signed_out"} }
        result, err := s.store.OwnedApps(appstore.OwnedAppsInput{Account:account.Account, Page:req.Page, Limit:100})
        if err != nil { return response{Status:"error", ErrorCode:"history_failed"} }
        rows := make([]appRow, 0, len(result.Results))
        for _, app := range result.Results {
            if app.ID <= 0 || strings.TrimSpace(app.Name) == "" { continue }
            row := appRow{ID:strconv.FormatInt(app.ID,10), BundleID:app.BundleID, Name:app.Name, Version:app.Version}
            if !app.PurchaseDate.IsZero() { row.PurchaseDate = app.PurchaseDate.Format("2006-01-02") }
            var platforms []string
            for _, platform := range app.Platforms { platforms = append(platforms,string(platform)) }
            row.Kind = strings.Join(platforms,", ")
            rows = append(rows,row)
        }
        return response{Status:"ok", Apps:rows, Page:result.Page, Total:result.TotalCount, Count:result.Count}
    case "logout":
        s.reset()
        return response{Status:"signed_out"}
    default:
        return response{Status:"error", ErrorCode:"invalid_input"}
    }
}
func main() {
    var s session
    defer func(){ if s.keys != nil { s.keys.reset() } }()
    scanner := bufio.NewScanner(os.Stdin)
    scanner.Buffer(make([]byte,4096),64*1024)
    encoder := json.NewEncoder(os.Stdout)
    for scanner.Scan() {
        var req request
        out := response{Status:"error", ErrorCode:"invalid_input"}
        if err := json.Unmarshal(scanner.Bytes(), &req); err == nil { out = s.handle(req) }
        clear(scanner.Bytes())
        out.Bridge = true
        if err := encoder.Encode(out); err != nil { return }
    }
}
