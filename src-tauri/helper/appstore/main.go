// iOSBox.ru Loader integration of the MIT-licensed ipatool library.
// The process receives only private JSON requests over stdin and emits sanitized replies.
// Credentials and cookies remain in memory. Downloaded IPA metadata may identify its purchasing account.
package main

import (
    "bufio"
    "archive/zip"
    "howett.net/plist"
    "context"
    "io"
    "path/filepath"
    "time"
    "encoding/json"
    "errors"
    "net/http/cookiejar"
    "os"
    "strconv"
    "strings"
    storehttp "github.com/majd/ipatool/v2/pkg/http"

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
    ID string `json:"id"`
    Path string `json:"path"`
    VersionID string `json:"versionId"`
}
type appRow struct {
    ID string `json:"id,omitempty"`
    BundleID string `json:"bundleId,omitempty"`
    Name string `json:"name"`
    Version string `json:"version,omitempty"`
    PurchaseDate string `json:"purchaseDate,omitempty"`
    Kind string `json:"kind,omitempty"`
    IconURL string `json:"iconUrl,omitempty"`
    Artist string `json:"artist,omitempty"`
    Genre string `json:"genre,omitempty"`
}
type versionInfo struct {
    ID string `json:"id"`
    DisplayVersion string `json:"displayVersion,omitempty"`
    ReleaseDate string `json:"releaseDate,omitempty"`
    ReleaseDateEstimated bool `json:"releaseDateEstimated,omitempty"`
    MinimumOS string `json:"minimumOs,omitempty"`
    Latest bool `json:"latest"`
}
type response struct {
    Bridge bool `json:"bridge"`
    Status string `json:"status"`
    Email string `json:"email,omitempty"`
    Country string `json:"country,omitempty"`
    ErrorCode string `json:"errorCode,omitempty"`
    Apps []appRow `json:"apps,omitempty"`
    Page int `json:"page,omitempty"`
    Total int `json:"total,omitempty"`
    Count int `json:"count,omitempty"`
    Versions []versionInfo `json:"versions,omitempty"`
    Version *versionInfo `json:"version,omitempty"`
    MinimumOS string `json:"minimumOs,omitempty"`
    BundleID string `json:"bundleId,omitempty"`
    ActualVersion string `json:"actualVersion,omitempty"`
    IconURL string `json:"iconUrl,omitempty"`
}
type session struct {
    keys *memoryKeys
    store appstore.AppStore
    pendingEmail string
    pendingPassword string
    lastError string
    snapshot []appstore.App
    snapshotTotal int
    snapshotReady bool
    owned map[int64]appstore.App
    verified map[int64]appstore.App
    versions map[int64]map[string]versionInfo
}
func (s *session) reset() {
    if s.keys != nil { s.keys.reset() }
    s.pendingEmail, s.pendingPassword = "", ""
    s.lastError = ""
    s.snapshot, s.snapshotTotal, s.snapshotReady = nil, 0, false
    s.owned = make(map[int64]appstore.App)
    s.verified = make(map[int64]appstore.App)
    s.versions = make(map[int64]map[string]versionInfo)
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
        if s.pendingEmail != "" { return response{Status:"two_factor", Email:s.pendingEmail} }
        if s.lastError != "" { return response{Status:"error", ErrorCode:s.lastError} }
        if s.store == nil { return response{Status:"signed_out"} }
        account, err := s.store.AccountInfo()
        if err != nil { return response{Status:"signed_out"} }
        return response{Status:"signed_in", Email:account.Account.Email, Country:storeCountry(account.Account.StoreFront)}
    case "login", "verify":
        if req.Action == "verify" {
            if s.pendingEmail == "" || s.pendingPassword == "" || len(req.Code) != 6 {
                return response{Status:"error", ErrorCode:"verification_expired"}
            }
            req.Email, req.Password = s.pendingEmail, s.pendingPassword
        } else {
            s.reset()
            req.Code = ""
        }
        if len(req.Email) == 0 || len(req.Email) > 320 || len(req.Password) == 0 || len(req.Password) > 1024 {
            return response{Status:"error", ErrorCode:"invalid_input"}
        }
        result, err := s.store.Login(appstore.LoginInput{Email:req.Email, Password:req.Password, AuthCode:req.Code})
        // The pinned engine already retries HTTP 204/429/5xx and honors Retry-After.
        // Retry only an otherwise unusable initial response once, after a longer pause.
        if retryInitialLogin(req, err) {
            time.Sleep(10*time.Second)
            s.reset()
            result, err = s.store.Login(appstore.LoginInput{Email:req.Email, Password:req.Password})
        }
        if errors.Is(err, appstore.ErrAuthCodeRequired) {
            s.pendingEmail, s.pendingPassword = req.Email, req.Password
            return response{Status:"two_factor", Email:req.Email}
        }
        s.pendingEmail, s.pendingPassword = "", ""
        if err != nil {
            code := diagnostic(err, "login_failed")
            s.reset()
            s.lastError = code
            return response{Status:"error", ErrorCode:code}
        }
        return response{Status:"signed_in", Email:result.Account.Email, Country:storeCountry(result.Account.StoreFront)}
    case "list":
        if s.store == nil { return response{Status:"signed_out"} }
        if req.Page < 1 || req.Page > 200 { return response{Status:"error", ErrorCode:"invalid_input"} }
        account, err := s.store.AccountInfo()
        if err != nil { return response{Status:"signed_out"} }
        if req.Page == 1 || !s.snapshotReady {
            // The pinned implementation retrieves and sorts the entire library before slicing.
            // Fetch once, then serve local pages. The CI patch raises only the local slice limit.
            result, err := s.store.OwnedApps(appstore.OwnedAppsInput{Account:account.Account, Page:1, Limit:historySnapshotLimit})
            if err != nil { return response{Status:"error", ErrorCode:diagnostic(err,"history_failed")} }
            s.snapshot, s.snapshotTotal, s.snapshotReady = result.Results, result.TotalCount, true
            s.owned = make(map[int64]appstore.App)
    s.verified = make(map[int64]appstore.App)
            s.versions = make(map[int64]map[string]versionInfo)
        }
        pageApps := historyPage(s.snapshot,req.Page)
        country := storeCountry(account.Account.StoreFront)
        icons := fetchCatalog(pageApps, country)
        rows := make([]appRow, 0, len(pageApps))
        for _, app := range pageApps {
            if app.ID <= 0 { continue }
            s.owned[app.ID] = app
            meta := icons[app.ID]
            row := appRow{ID:strconv.FormatInt(app.ID,10), BundleID:app.BundleID, Name:displayOwnedName(app), Version:app.Version, IconURL:meta.Artwork, Artist:meta.Artist, Genre:meta.Genre}
            if !app.PurchaseDate.IsZero() { row.PurchaseDate = app.PurchaseDate.Format("2006-01-02") }
            var platforms []string
            for _, platform := range app.Platforms { platforms = append(platforms,string(platform)) }
            row.Kind = strings.Join(platforms,", ")
            rows = append(rows,row)
        }
        return response{Status:"ok", Apps:rows, Page:req.Page, Total:s.snapshotTotal, Count:len(pageApps), Country:country}
    case "versions", "version_metadata":
        return s.getVersions(req)
    case "download":
        return s.download(req)
    case "logout":
        s.reset()
        return response{Status:"signed_out"}
    default:
        return response{Status:"error", ErrorCode:"invalid_input"}
    }
}
const historySnapshotLimit = 20000
func historyPage(apps []appstore.App,page int) []appstore.App {
    if page<1 || page>200 { return nil }
    start:=(page-1)*100
    if start>=len(apps) { return nil }
    end:=start+100
    if end>len(apps) { end=len(apps) }
    return apps[start:end]
}
func displayOwnedName(app appstore.App) string {
    if strings.TrimSpace(app.Name)!="" { return app.Name }
    return "App Store ID: "+strconv.FormatInt(app.ID,10)
}
func retryInitialLogin(req request, err error) bool {
    return req.Action == "login" && req.Code == "" && err != nil &&
        !errors.Is(err, appstore.ErrAuthCodeRequired) && diagnostic(err, "login_failed") == "apple_response"
}
// Expose only fixed categories and numeric HTTP status; never raw upstream errors.
func diagnostic(err error, fallback string) string {
    message := strings.ToLower(err.Error())
    var httpErr *storehttp.UnexpectedResponseError
    if errors.As(err, &httpErr) && httpErr.StatusCode >= 100 && httpErr.StatusCode <= 599 {
        return "apple_http_" + strconv.Itoa(httpErr.StatusCode)
    }
    switch {
    case strings.Contains(message,"failed to initialize sap action signer"), strings.Contains(message,"sap action signer is not configured"), strings.Contains(message,"sap action signer factory returned nil"): return "sap_init"
    case strings.Contains(message,"failed to get bag"): return "apple_bag"
    case strings.Contains(message,"failed to get mac address"): return "machine_identity"
    case strings.Contains(message,"account is disabled"): return "account_disabled"
    case strings.Contains(message,"rate limited"), strings.Contains(message,"rate limited authentication"): return "apple_rate_limit"
    case strings.Contains(message,"no usable authentication response"): return "apple_response"
    case strings.Contains(message,"failed to sign apple action"): return "sap_sign"
    case strings.Contains(message,"failed to get storefront header"): return "storefront_missing"
    case strings.Contains(message,"failed to make round trip"), strings.Contains(message,"request failed"): return "network_request"
    default: return fallback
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

func mobilePlatform(app appstore.App) appstore.Platform {
    platform := appstore.Platform("")
    for _, p := range app.Platforms {
        if p == appstore.PlatformIPhone { return p }
        if p == appstore.PlatformIPad { platform = p }
    }
    return platform
}
func validMinimumOS(value string) bool {
    parts := strings.Split(value, ".")
    if len(parts) < 1 || len(parts) > 3 { return false }
    for _, part := range parts {
        if len(part) == 0 || len(part) > 3 { return false }
        for _, ch := range part { if ch < '0' || ch > '9' { return false } }
    }
    return true
}
func validVersionID(id string) bool {
    n, err := strconv.ParseUint(id,10,64)
    return err == nil && n > 0 && strconv.FormatUint(n,10) == id
}
func versionFailure(err error, fallback string) response {
    code := diagnostic(err,fallback)
    if errors.Is(err,appstore.ErrLicenseRequired) { code = "license_required" }
    if errors.Is(err,appstore.ErrPasswordTokenExpired) { code = "session_expired" }
    return response{Status:"error",ErrorCode:code}
}
func (s *session) getVersions(req request) response {
    fail := func(code string) response { return response{Status:"error",ErrorCode:code} }
    if s.store == nil { return response{Status:"signed_out"} }
    id, err := strconv.ParseInt(req.ID,10,64)
    if err != nil || id <= 0 { return fail("invalid_input") }
    app, owned := s.owned[id]
    if !owned { app, owned = s.verified[id] }
    // A user-selected ID can be checked with Apple without purchasing it.
    // Only a successful authenticated response enables later version metadata/download.
    probing := !owned
    if probing {
        if req.Action != "versions" { return fail("not_in_library") }
        app = appstore.App{ID:id, Platforms:[]appstore.Platform{appstore.PlatformIPhone}}
    }
    platform := mobilePlatform(app)
    if platform == "" { return fail("unsupported_platform") }
    account, err := s.store.AccountInfo()
    if err != nil { return response{Status:"signed_out"} }
    if req.Action == "versions" {
        out, err := s.store.ListVersions(appstore.ListVersionsInput{Account:account.Account, App:app, Platform:platform})
        if err != nil { if _, inHistory:=s.owned[id]; !inHistory { delete(s.verified,id); delete(s.versions,id) }; return versionFailure(err,"versions_failed") }
        if len(out.ExternalVersionIdentifiers)>4096 { return fail("versions_limit") }
        versions := make(map[string]versionInfo)
        rows := make([]versionInfo,0,len(out.ExternalVersionIdentifiers)+1)
        add := func(v string) {
            if !validVersionID(v) { return }
            if _, exists := versions[v]; exists { return }
            meta := s.versions[id][v]
            meta.ID = v
            meta.Latest = v == out.LatestExternalVersionID
            versions[v] = meta
            rows = append(rows,meta)
        }
        add(out.LatestExternalVersionID)
        for _, v := range out.ExternalVersionIdentifiers { add(v) }
        if len(rows)==0 { return fail("versions_failed") }
        if _, inHistory:=s.owned[id]; !inHistory { s.verified[id]=app }
        s.versions[id] = versions
        icon:=safeArtwork(out.ArtworkURL)
        return response{Status:"ok",Versions:rows,IconURL:icon}
    }
    meta, ok := s.versions[id][req.VersionID]
    if !validVersionID(req.VersionID) || !ok { return fail("version_not_listed") }
    if meta.DisplayVersion == "" {
        ctx, cancel := context.WithTimeout(context.Background(),90*time.Second)
        defer cancel()
        out, err := s.store.GetVersionMetadata(appstore.GetVersionMetadataInput{Context:ctx, Account:account.Account, App:app, VersionID:req.VersionID, Platform:platform})
        if err != nil { return versionFailure(err,"version_metadata_failed") }
        if strings.TrimSpace(out.DisplayVersion)=="" || len(out.DisplayVersion)>100 { return fail("version_metadata_failed") }
        meta.DisplayVersion = out.DisplayVersion
        if validMinimumOS(out.MinimumOSVersion) { meta.MinimumOS = out.MinimumOSVersion }
        meta.ReleaseDateEstimated = out.ReleaseDateEstimated
        if !out.ReleaseDate.IsZero() { meta.ReleaseDate = out.ReleaseDate.Format("2006-01-02") }
        s.versions[id][req.VersionID] = meta
    }
    return response{Status:"ok",Version:&meta}
}
// Inspect the primary app's actual plist, not the latest/stale catalog metadata.
func inspectIPA(path string) (bundle, version, minimumOS string, err error) {
    reader, err := zip.OpenReader(path)
    if err != nil { return "","","",err }
    defer reader.Close()
    found := false
    for _, f := range reader.File {
        parts := strings.Split(f.Name,"/")
        if len(parts)!=3 || parts[0]!="Payload" || !strings.HasSuffix(parts[1],".app") || parts[2]!="Info.plist" { continue }
        if found || f.UncompressedSize64 > 2*1024*1024 { return "","","",errors.New("invalid app metadata") }
        found = true
        rc, e := f.Open()
        if e != nil { return "","","",e }
        data,e := io.ReadAll(io.LimitReader(rc,2*1024*1024+1))
        rc.Close()
        if e!=nil || len(data)>2*1024*1024 { return "","","",errors.New("invalid app metadata") }
        var info struct { Bundle string `plist:"CFBundleIdentifier"`; Version string `plist:"CFBundleShortVersionString"`; Minimum string `plist:"MinimumOSVersion"` }
        if _, e = plist.Unmarshal(data,&info); e!=nil { return "","","",e }
        bundle,version,minimumOS = info.Bundle,info.Version,info.Minimum
    }
    if !found || bundle=="" || version=="" { return "","","",errors.New("app metadata missing") }
    return
}
func (s *session) download(req request) response {
    fail := func(code string) response { return response{Status:"error",ErrorCode:code} }
    if s.store == nil { return response{Status:"signed_out"} }
    id, err := strconv.ParseInt(req.ID,10,64)
    app, owned := s.owned[id]
    if !owned { app, owned = s.verified[id] }
    if err != nil || id <= 0 || !owned { return fail("not_in_library") }
    platform := appstore.Platform("")
    for _, p := range app.Platforms {
        if p == appstore.PlatformIPhone { platform = p; break }
        if p == appstore.PlatformIPad { platform = p }
    }
    if platform == "" { return fail("unsupported_platform") }
    if req.VersionID != "" {
        meta, ok := s.versions[id][req.VersionID]
        if !validVersionID(req.VersionID) || !ok || meta.DisplayVersion=="" { return fail("version_not_verified") }
    }
    if !filepath.IsAbs(req.Path) || !strings.EqualFold(filepath.Ext(req.Path), ".ipa") { return fail("invalid_destination") }
    if _, err := os.Lstat(req.Path); !os.IsNotExist(err) { return fail("destination_exists") }
    account, err := s.store.AccountInfo()
    if err != nil { return response{Status:"signed_out"} }
    folder, err := os.MkdirTemp(filepath.Dir(req.Path), ".iosbox-download-")
    if err != nil { return fail("destination_unavailable") }
    defer os.RemoveAll(folder)
    staged := filepath.Join(folder,"app.ipa")
    ctx, cancel := context.WithTimeout(context.Background(), 25*time.Minute)
    defer cancel()
    result, err := s.store.Download(appstore.DownloadInput{Context:ctx, Account:account.Account, App:app, OutputPath:staged, Platform:platform, ExternalVersionID:req.VersionID})
    if err != nil {
        if errors.Is(err,appstore.ErrLicenseRequired) { return fail("license_required") }
        if errors.Is(err,appstore.ErrPasswordTokenExpired) { return fail("session_expired") }
        return fail(diagnostic(err,"download_failed"))
    }
    if result.DestinationPath != staged { return fail("download_failed") }
    minimumOS, actualBundle, actualVersion := "", "", ""
    if req.VersionID != "" {
        bundle, version, minimum, err := inspectIPA(staged)
        if err != nil || (app.BundleID!="" && bundle!=app.BundleID) || version!=s.versions[id][req.VersionID].DisplayVersion { return fail("version_mismatch") }
        // Keep Apple-provided purchase/license metadata. Never decrypt or re-sign.
        if err := s.store.ReplicateSinf(appstore.ReplicateSinfInput{Sinfs:result.Sinfs, PackagePath:staged}); err != nil { return fail("license_metadata_failed") }
        minimumOS, actualBundle, actualVersion = minimum, bundle, version
    }
    src, err := os.Open(staged)
    if err != nil { return fail("download_failed") }
    defer src.Close()
    // Never overwrite an existing file, even if it appeared during the download.
    dst, err := os.OpenFile(req.Path, os.O_CREATE|os.O_WRONLY|os.O_EXCL, 0600)
    if err != nil { return fail("destination_unavailable") }
    _, copyErr := io.Copy(dst,src)
    closeErr := dst.Close()
    if copyErr != nil || closeErr != nil {
        _ = os.Remove(req.Path)
        return fail("destination_unavailable")
    }
    return response{Status:"ok",MinimumOS:minimumOS,BundleID:actualBundle,ActualVersion:actualVersion}
}
