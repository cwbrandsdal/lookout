#ifndef _WIN32
#error "lookout_environment only builds on Windows"
#endif
#ifndef NAPI_VERSION
#define NAPI_VERSION 8
#endif
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#ifndef NOMINMAX
#define NOMINMAX
#endif

#include <windows.h>
#include <algorithm>
#include <cstdint>
#include <cwchar>
#include <memory>
#include <string>
#include <vector>
#ifndef LOOKOUT_ENV_UNIT_TEST
#include <node_api.h>
#endif

static_assert(sizeof(wchar_t) == sizeof(char16_t), "Windows UTF-16 wchar_t required");

namespace lookout_env {

constexpr wchar_t kSystemKey[] = L"SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment";
constexpr wchar_t kUserKey[] = L"Environment";
constexpr DWORD kMaxAttempts = 4, kMaxValueRetries = 10;
constexpr size_t kMaxNameChars = 16384, kMaxValueBytes = 4 * 1024 * 1024, kInitCapBytes = 65536;

struct RegistryEntry { std::wstring name; bool expandable = false; std::wstring value; };

struct RegOps {
  decltype(&RegOpenKeyExW) open = RegOpenKeyExW;
  decltype(&RegQueryInfoKeyW) queryInfo = RegQueryInfoKeyW;
  decltype(&RegEnumValueW) enumValue = RegEnumValueW;
  decltype(&RegCloseKey) close = RegCloseKey;
};

struct RegKey {
  HKEY handle = nullptr;
  decltype(&RegCloseKey) closeFn = RegCloseKey;
  ~RegKey() { if (handle != nullptr) closeFn(handle); }
  RegKey() = default;
  RegKey(const RegKey&) = delete;
  RegKey& operator=(const RegKey&) = delete;
};

static bool Fail(std::string& error, const char* msg, const char* label, LONG code = -1) {
  error = std::string(msg) + label + " environment key";
  if (code >= 0) error += " (error " + std::to_string(code) + ")";
  return false;
}

bool ReadHive(HKEY root, const wchar_t* subkey, const char* label, bool allowMissing,
              std::vector<RegistryEntry>& out, std::string& error, const RegOps& ops = {}) {
  RegKey key;
  key.closeFn = ops.close;
  if (const LONG err = ops.open(root, subkey, 0, KEY_QUERY_VALUE, &key.handle); err != ERROR_SUCCESS) {
    if (allowMissing && err == ERROR_FILE_NOT_FOUND) { out.clear(); return true; }
    return Fail(error, "Failed to open ", label, err);
  }

  for (DWORD attempt = 0; attempt < kMaxAttempts; ++attempt) {
    DWORD beforeCount = 0, maxNameChars = 0, maxDataBytes = 0, enumerated = 0;
    FILETIME beforeWrite{};
    if (const LONG err = ops.queryInfo(key.handle, nullptr, nullptr, nullptr, nullptr, nullptr, nullptr,
                                       &beforeCount, &maxNameChars, &maxDataBytes, nullptr, &beforeWrite);
        err != ERROR_SUCCESS) return Fail(error, "Failed to query ", label, err);
    if (maxNameChars >= kMaxNameChars) return Fail(error, "Value name exceeds limit in ", label);

    out.clear();
    out.reserve(beforeCount);
    std::vector<wchar_t> nameBuf(std::max<size_t>(static_cast<size_t>(maxNameChars) + 1, 256));
    const size_t initBytes = std::min<size_t>(maxDataBytes, kInitCapBytes);
    std::vector<wchar_t> dataBuf(std::max<size_t>((initBytes + sizeof(wchar_t) - 1) / sizeof(wchar_t) + 1, 256));
    bool retryAttempt = false;

    for (DWORD index = 0;; ++index) {
      DWORD nameLen = 0, dataBytes = 0, type = REG_NONE;
      LONG status = ERROR_SUCCESS;
      bool skipOversizedNonString = false;

      for (DWORD retry = 0;; ++retry) {
        nameLen = static_cast<DWORD>(nameBuf.size());
        dataBytes = static_cast<DWORD>(dataBuf.size() * sizeof(wchar_t));
        type = REG_NONE;
        status = ops.enumValue(key.handle, index, nameBuf.data(), &nameLen, nullptr, &type,
                               reinterpret_cast<LPBYTE>(dataBuf.data()), &dataBytes);
        if (status != ERROR_MORE_DATA) break;
        if (retry >= kMaxValueRetries) { retryAttempt = true; break; }
        if (dataBytes > dataBuf.size() * sizeof(wchar_t)) {
          if (dataBytes > kMaxValueBytes) {
            DWORD probeLen = static_cast<DWORD>(nameBuf.size()), probeType = REG_NONE;
            const LONG probe = ops.enumValue(key.handle, index, nameBuf.data(), &probeLen, nullptr, &probeType, nullptr, nullptr);
            if (probe == ERROR_SUCCESS && probeType != REG_SZ && probeType != REG_EXPAND_SZ) {
              skipOversizedNonString = true; status = ERROR_SUCCESS; break;
            }
            if (probe == ERROR_MORE_DATA && nameBuf.size() < kMaxNameChars) {
              nameBuf.resize(std::min<size_t>(nameBuf.size() * 4, kMaxNameChars)); continue;
            }
            return Fail(error, "Value data exceeds limit in ", label);
          }
          dataBuf.resize((static_cast<size_t>(dataBytes) + sizeof(wchar_t) - 1) / sizeof(wchar_t) + 1);
        } else {
          if (nameBuf.size() >= kMaxNameChars) return Fail(error, "Value name exceeds limit in ", label);
          nameBuf.resize(std::min<size_t>(nameBuf.size() * 4, kMaxNameChars));
        }
      }

      if (retryAttempt || status == ERROR_NO_MORE_ITEMS) break;
      if (status != ERROR_SUCCESS) return Fail(error, "Failed to enumerate ", label, status);
      ++enumerated;
      if (skipOversizedNonString) continue;
      if (nameLen >= nameBuf.size() || dataBytes > dataBuf.size() * sizeof(wchar_t))
        return Fail(error, "Invalid value bounds in ", label);
      if (nameLen == 0 || (type != REG_SZ && type != REG_EXPAND_SZ)) continue;
      if ((dataBytes % sizeof(wchar_t)) != 0) return Fail(error, "Invalid UTF-16 byte length in ", label);
      const size_t valueLen = wcsnlen(dataBuf.data(), dataBytes / sizeof(wchar_t));
      out.push_back({std::wstring(nameBuf.data(), nameLen), type == REG_EXPAND_SZ, std::wstring(dataBuf.data(), valueLen)});
    }

    if (retryAttempt) continue;
    DWORD afterCount = 0;
    FILETIME afterWrite{};
    if (const LONG err = ops.queryInfo(key.handle, nullptr, nullptr, nullptr, nullptr, nullptr, nullptr,
                                       &afterCount, nullptr, nullptr, nullptr, &afterWrite);
        err != ERROR_SUCCESS) return Fail(error, "Failed to verify ", label, err);
    if (beforeWrite.dwLowDateTime == afterWrite.dwLowDateTime &&
        beforeWrite.dwHighDateTime == afterWrite.dwHighDateTime &&
        beforeCount == afterCount && enumerated == afterCount) return true;
  }
  return Fail(error, "Concurrent modification while reading ", label);
}

#ifndef LOOKOUT_ENV_UNIT_TEST

struct ReadWork {
  napi_async_work handle = nullptr;
  napi_deferred deferred = nullptr;
  std::vector<RegistryEntry> system, user;
  std::string error;
};

static void RejectDeferred(napi_env env, napi_deferred deferred, const char* fallback, bool typeError = false) {
  bool pending = false;
  napi_value err = nullptr, msg = nullptr;
  if (!typeError && napi_is_exception_pending(env, &pending) == napi_ok && pending &&
      napi_get_and_clear_last_exception(env, &err) == napi_ok) {
    napi_reject_deferred(env, deferred, err);
    return;
  }
  if (napi_create_string_utf8(env, fallback, NAPI_AUTO_LENGTH, &msg) == napi_ok &&
      (typeError ? napi_create_type_error(env, nullptr, msg, &err)
                 : napi_create_error(env, nullptr, msg, &err)) == napi_ok) {
    napi_reject_deferred(env, deferred, err);
  }
}

static bool BuildList(napi_env env, const std::vector<RegistryEntry>& entries, napi_value vSz, napi_value vExp, napi_value* out) {
  if (napi_create_array_with_length(env, entries.size(), out) != napi_ok) return false;
  for (size_t i = 0; i < entries.size(); ++i) {
    napi_handle_scope scope = nullptr;
    if (napi_open_handle_scope(env, &scope) != napi_ok) return false;
    napi_value item = nullptr, jsName = nullptr, jsVal = nullptr;
    const auto& e = entries[i];
    const bool ok =
        napi_create_object(env, &item) == napi_ok &&
        napi_create_string_utf16(env, reinterpret_cast<const char16_t*>(e.name.data()), e.name.size(), &jsName) == napi_ok &&
        napi_create_string_utf16(env, reinterpret_cast<const char16_t*>(e.value.data()), e.value.size(), &jsVal) == napi_ok &&
        napi_set_named_property(env, item, "name", jsName) == napi_ok &&
        napi_set_named_property(env, item, "type", e.expandable ? vExp : vSz) == napi_ok &&
        napi_set_named_property(env, item, "value", jsVal) == napi_ok &&
        napi_set_element(env, *out, static_cast<uint32_t>(i), item) == napi_ok;
    napi_close_handle_scope(env, scope);
    if (!ok) return false;
  }
  return true;
}

static void ExecuteRead(napi_env, void* data) {
  auto* w = static_cast<ReadWork*>(data);
  try {
    if (ReadHive(HKEY_LOCAL_MACHINE, kSystemKey, "system", false, w->system, w->error))
      ReadHive(HKEY_CURRENT_USER, kUserKey, "user", true, w->user, w->error);
  } catch (...) {
    w->error = "Failed to read Windows environment registry";
  }
}

static void CompleteRead(napi_env env, napi_status status, void* data) {
  std::unique_ptr<ReadWork> w(static_cast<ReadWork*>(data));
  napi_delete_async_work(env, w->handle);
  if (status == napi_cancelled) return;
  if (status != napi_ok || !w->error.empty()) {
    RejectDeferred(env, w->deferred, !w->error.empty() ? w->error.c_str() : "Async environment read failed");
    return;
  }
  napi_value vSz = nullptr, vExp = nullptr, sysArr = nullptr, usrArr = nullptr, result = nullptr;
  const bool ok = napi_create_string_utf8(env, "REG_SZ", NAPI_AUTO_LENGTH, &vSz) == napi_ok &&
                  napi_create_string_utf8(env, "REG_EXPAND_SZ", NAPI_AUTO_LENGTH, &vExp) == napi_ok &&
                  BuildList(env, w->system, vSz, vExp, &sysArr) &&
                  BuildList(env, w->user, vSz, vExp, &usrArr) &&
                  napi_create_object(env, &result) == napi_ok &&
                  napi_set_named_property(env, result, "system", sysArr) == napi_ok &&
                  napi_set_named_property(env, result, "user", usrArr) == napi_ok;
  if (!ok) RejectDeferred(env, w->deferred, "Failed to construct environment result");
  else napi_resolve_deferred(env, w->deferred, result);
}

static napi_value ReadEnvironment(napi_env env, napi_callback_info info) {
  size_t argc = 0;
  napi_deferred deferred = nullptr;
  napi_value promise = nullptr, resource = nullptr;
  if (napi_get_cb_info(env, info, &argc, nullptr, nullptr, nullptr) != napi_ok ||
      napi_create_promise(env, &deferred, &promise) != napi_ok) return nullptr;
  if (argc != 0) { RejectDeferred(env, deferred, "readEnvironment takes no arguments", true); return promise; }
  auto w = std::make_unique<ReadWork>();
  w->deferred = deferred;
  if (napi_create_string_utf8(env, "lookout_environment:readEnvironment", NAPI_AUTO_LENGTH, &resource) != napi_ok ||
      napi_create_async_work(env, nullptr, resource, ExecuteRead, CompleteRead, w.get(), &w->handle) != napi_ok ||
      napi_queue_async_work(env, w->handle) != napi_ok) {
    if (w->handle != nullptr) napi_delete_async_work(env, w->handle);
    RejectDeferred(env, deferred, "Failed to queue async environment read");
    return promise;
  }
  w.release();
  return promise;
}

#endif  // LOOKOUT_ENV_UNIT_TEST

}  // namespace lookout_env

#ifndef LOOKOUT_ENV_UNIT_TEST
NAPI_MODULE_INIT() {
  napi_value fn = nullptr;
  if (napi_create_function(env, "readEnvironment", NAPI_AUTO_LENGTH, lookout_env::ReadEnvironment, nullptr, &fn) != napi_ok ||
      napi_set_named_property(env, exports, "readEnvironment", fn) != napi_ok) return nullptr;
  return exports;
}
#endif
