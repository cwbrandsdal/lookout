#define LOOKOUT_ENV_UNIT_TEST
#include "registry.cpp"

#include <cstring>
#include <iostream>

namespace {

struct FakeValue {
  std::wstring name;
  DWORD type = REG_SZ;
  std::vector<BYTE> data;
};

struct FakeState {
  LONG openError = ERROR_SUCCESS;
  LONG enumError = ERROR_SUCCESS;
  DWORD queryCalls = 0;
  DWORD enumCalls = 0;
  int openHandles = 0;
  bool mutateFirstPass = false;
  bool mutateAlways = false;
  bool changeCountOnVerifyOnce = false;
  DWORD reportedMaxName = 0;
  DWORD reportedMaxData = 0;
  FILETIME writeTime{100, 200};
  std::vector<FakeValue> values;
  HKEY expectedRoot = nullptr;
  std::wstring expectedSubkey;
  REGSAM seenSam = 0;
};

FakeState* gState = nullptr;
const HKEY kFakeHandle = reinterpret_cast<HKEY>(static_cast<uintptr_t>(0x12345));

std::vector<BYTE> BytesFromWString(const std::wstring& s, bool includeNul = true) {
  const size_t chars = s.size() + (includeNul ? 1 : 0);
  std::vector<BYTE> out(chars * sizeof(wchar_t));
  if (chars > 0) std::memcpy(out.data(), s.c_str(), chars * sizeof(wchar_t));
  return out;
}

LSTATUS WINAPI FakeOpen(HKEY hKey, LPCWSTR lpSubKey, DWORD ulOptions, REGSAM samDesired, PHKEY phkResult) {
  if (ulOptions != 0) return ERROR_INVALID_PARAMETER;
  gState->seenSam = samDesired;
  if (gState->expectedRoot != nullptr && hKey != gState->expectedRoot) return ERROR_INVALID_HANDLE;
  if (!gState->expectedSubkey.empty() && gState->expectedSubkey != lpSubKey) return ERROR_FILE_NOT_FOUND;
  if (gState->openError != ERROR_SUCCESS) return gState->openError;
  *phkResult = kFakeHandle;
  ++gState->openHandles;
  return ERROR_SUCCESS;
}

LSTATUS WINAPI FakeClose(HKEY hKey) {
  if (hKey == kFakeHandle) --gState->openHandles;
  return ERROR_SUCCESS;
}

LSTATUS WINAPI FakeQueryInfo(HKEY hKey, LPWSTR, LPDWORD, LPDWORD, LPDWORD, LPDWORD, LPDWORD,
                             LPDWORD lpcValues, LPDWORD lpcbMaxValueNameLen, LPDWORD lpcbMaxValueLen,
                             LPDWORD, PFILETIME lpftLastWriteTime) {
  if (hKey != kFakeHandle) return ERROR_INVALID_HANDLE;
  ++gState->queryCalls;
  if (lpcValues) {
    *lpcValues = static_cast<DWORD>(gState->values.size());
    if (gState->changeCountOnVerifyOnce && gState->queryCalls == 2) *lpcValues += 1;
  }
  if (lpcbMaxValueNameLen) *lpcbMaxValueNameLen = gState->reportedMaxName;
  if (lpcbMaxValueLen) *lpcbMaxValueLen = gState->reportedMaxData;
  if (lpftLastWriteTime) {
    *lpftLastWriteTime = gState->writeTime;
    if (gState->mutateAlways || (gState->mutateFirstPass && gState->queryCalls == 2)) {
      lpftLastWriteTime->dwLowDateTime += gState->queryCalls;
    }
  }
  return ERROR_SUCCESS;
}

LSTATUS WINAPI FakeEnumValue(HKEY hKey, DWORD dwIndex, LPWSTR lpValueName, LPDWORD lpcchValueName,
                             LPDWORD, LPDWORD lpType, LPBYTE lpData, LPDWORD lpcbData) {
  if (hKey != kFakeHandle) return ERROR_INVALID_HANDLE;
  ++gState->enumCalls;
  if (gState->enumError != ERROR_SUCCESS) return gState->enumError;
  if (dwIndex >= gState->values.size()) return ERROR_NO_MORE_ITEMS;
  const auto& v = gState->values[dwIndex];
  const DWORD neededNameChars = static_cast<DWORD>(v.name.size() + 1);
  if (*lpcchValueName < neededNameChars) {
    if (lpType) *lpType = v.type;
    if (lpcbData) *lpcbData = static_cast<DWORD>(v.data.size());
    return ERROR_MORE_DATA;
  }
  if (lpData != nullptr) {
    const DWORD neededBytes = static_cast<DWORD>(v.data.size());
    if (*lpcbData < neededBytes) {
      if (lpType) *lpType = v.type;
      *lpcbData = neededBytes;
      return ERROR_MORE_DATA;
    }
    if (neededBytes > 0) std::memcpy(lpData, v.data.data(), neededBytes);
    *lpcbData = neededBytes;
  }
  std::memcpy(lpValueName, v.name.c_str(), neededNameChars * sizeof(wchar_t));
  *lpcchValueName = static_cast<DWORD>(v.name.size());
  if (lpType) *lpType = v.type;
  return ERROR_SUCCESS;
}

const lookout_env::RegOps kFakeOps{FakeOpen, FakeQueryInfo, FakeEnumValue, FakeClose};

void Expect(bool cond, const char* msg) {
  if (!cond) {
    std::cerr << "FAIL: " << msg << "\n";
    std::exit(1);
  }
}

void TestStringsAndFiltering() {
  FakeState state;
  state.expectedRoot = HKEY_CURRENT_USER;
  state.expectedSubkey = lookout_env::kUserKey;
  const std::wstring embeddedNul = std::wstring(L"keep", 4) + std::wstring(1, L'\0') + L"ignored\0";
  state.values = {
      {L"", REG_SZ, BytesFromWString(L"default-value")},
      {L"UNICODE_BMP", REG_SZ, BytesFromWString(L"\u00F8\u00E6\u00E5\u03A9\u4E2D")},
      {L"SURROGATE", REG_SZ, BytesFromWString(L"\U0001F600\U0001F680")},
      {L"MULTILINE_CRLF", REG_SZ, BytesFromWString(L"line1\r\nline2\nline3\r\n")},
      {L"EMPTY_NUL", REG_SZ, BytesFromWString(L"")},
      {L"EMPTY_ZERO_BYTES", REG_SZ, {}},
      {L"UNEXPANDED", REG_EXPAND_SZ, BytesFromWString(L"%SystemRoot%\\System32;%USERPROFILE%")},
      {L"NO_NUL", REG_SZ, BytesFromWString(L"unterminated", false)},
      {L"EMBEDDED_NUL", REG_SZ, BytesFromWString(embeddedNul, false)},
      {L"DWORD_SKIP", REG_DWORD, {1, 0, 0, 0}},
      {L"ODD_BINARY_SKIP", REG_BINARY, {0xAA, 0xBB, 0xCC}},
      {L"MULTI_SZ_SKIP", REG_MULTI_SZ, BytesFromWString(L"a")},
  };
  gState = &state;
  std::vector<lookout_env::RegistryEntry> out;
  std::string err;
  Expect(lookout_env::ReadHive(HKEY_CURRENT_USER, lookout_env::kUserKey, "user", true, out, err, kFakeOps),
         "ReadHive should succeed on valid mixed values");
  Expect(state.openHandles == 0, "Handle must be closed");
  Expect(state.seenSam == KEY_QUERY_VALUE, "Must open read-only with KEY_QUERY_VALUE");
  Expect(out.size() == 8, "Expected 8 string values after filtering default and non-string entries");
  Expect(out[0].name == L"UNICODE_BMP" && !out[0].expandable && out[0].value == L"\u00F8\u00E6\u00E5\u03A9\u4E2D", "Unicode BMP");
  Expect(out[1].name == L"SURROGATE" && out[1].value == L"\U0001F600\U0001F680", "Surrogate pairs");
  Expect(out[2].name == L"MULTILINE_CRLF" && out[2].value == L"line1\r\nline2\nline3\r\n", "CRLF preserved");
  Expect(out[3].name == L"EMPTY_NUL" && out[3].value.empty(), "Empty NUL string");
  Expect(out[4].name == L"EMPTY_ZERO_BYTES" && out[4].value.empty(), "Zero-byte empty string");
  Expect(out[5].name == L"UNEXPANDED" && out[5].expandable && out[5].value == L"%SystemRoot%\\System32;%USERPROFILE%", "Unexpanded REG_EXPAND_SZ");
  Expect(out[6].name == L"NO_NUL" && out[6].value == L"unterminated", "Non-NUL-terminated string");
  Expect(out[7].name == L"EMBEDDED_NUL" && out[7].value == L"keep", "Embedded NUL stops at first NUL");
}

void TestMissingAndAccessErrors() {
  std::vector<lookout_env::RegistryEntry> out;
  std::string err;

  // Missing user key -> []
  FakeState missingUser;
  missingUser.openError = ERROR_FILE_NOT_FOUND;
  gState = &missingUser;
  out.push_back({L"stale", false, L"x"});
  Expect(lookout_env::ReadHive(HKEY_CURRENT_USER, lookout_env::kUserKey, "user", true, out, err, kFakeOps),
         "Missing user key must succeed");
  Expect(out.empty() && missingUser.openHandles == 0, "Missing user key must yield empty list");

  // Access denied user key -> reject
  FakeState deniedUser;
  deniedUser.openError = ERROR_ACCESS_DENIED;
  gState = &deniedUser;
  Expect(!lookout_env::ReadHive(HKEY_CURRENT_USER, lookout_env::kUserKey, "user", true, out, err, kFakeOps),
         "Access denied user key must fail");
  Expect(err.find("error 5") != std::string::npos && deniedUser.openHandles == 0, "Error code reported cleanly");

  // Missing system key -> reject
  FakeState missingSystem;
  missingSystem.openError = ERROR_FILE_NOT_FOUND;
  gState = &missingSystem;
  Expect(!lookout_env::ReadHive(HKEY_LOCAL_MACHINE, lookout_env::kSystemKey, "system", false, out, err, kFakeOps),
         "Missing system key must fail");
  Expect(missingSystem.openHandles == 0, "No leaked handles");
}

void TestInvalidOddBytesAndOversized() {
  std::vector<lookout_env::RegistryEntry> out;
  std::string err;

  // Odd UTF-16 byte count in REG_SZ -> reject
  FakeState oddState;
  oddState.values = {{L"CORRUPT", REG_SZ, {0x41, 0x00, 0x42}}};
  gState = &oddState;
  Expect(!lookout_env::ReadHive(HKEY_CURRENT_USER, lookout_env::kUserKey, "user", true, out, err, kFakeOps),
         "Odd byte length REG_SZ must fail");
  Expect(err.find("Invalid UTF-16") != std::string::npos && oddState.openHandles == 0, "Invalid UTF-16 message");

  // Oversized REG_BINARY (>4 MiB) is skipped, while oversized REG_SZ rejects
  FakeState hugeBinary;
  hugeBinary.values = {
      {L"HUGE_BIN", REG_BINARY, std::vector<BYTE>(lookout_env::kMaxValueBytes + 16, 0x55)},
      {L"OK", REG_SZ, BytesFromWString(L"yes")},
  };
  gState = &hugeBinary;
  Expect(lookout_env::ReadHive(HKEY_CURRENT_USER, lookout_env::kUserKey, "user", true, out, err, kFakeOps),
         "Oversized non-string binary should be skipped safely");
  Expect(out.size() == 1 && out[0].name == L"OK" && out[0].value == L"yes" && hugeBinary.openHandles == 0, "OK entry preserved");

  FakeState hugeString;
  hugeString.values = {{L"HUGE_STR", REG_SZ, std::vector<BYTE>(lookout_env::kMaxValueBytes + 16, 0x41)}};
  gState = &hugeString;
  Expect(!lookout_env::ReadHive(HKEY_CURRENT_USER, lookout_env::kUserKey, "user", true, out, err, kFakeOps),
         "Oversized REG_SZ must reject");
  Expect(hugeString.openHandles == 0, "No leaked handles on oversized string");
}

void TestDynamicResizeAndRaces() {
  std::vector<lookout_env::RegistryEntry> out;
  std::string err;

  // Name and data both larger than RegQueryInfoKeyW initially claimed -> ERROR_MORE_DATA retries succeed
  FakeState growState;
  growState.reportedMaxName = 8;
  growState.reportedMaxData = 8;
  const std::wstring longName(3000, L'N');
  const std::wstring longVal(10000, L'V');
  growState.values = {{longName, REG_EXPAND_SZ, BytesFromWString(longVal)}};
  gState = &growState;
  Expect(lookout_env::ReadHive(HKEY_CURRENT_USER, lookout_env::kUserKey, "user", true, out, err, kFakeOps),
         "Dynamic growth on ERROR_MORE_DATA must succeed");
  Expect(out.size() == 1 && out[0].name == longName && out[0].value == longVal && growState.openHandles == 0,
         "Full grown name and value preserved");

  // Transient concurrent write (writeTime changes on first pass) -> retries and succeeds
  FakeState transientRace;
  transientRace.mutateFirstPass = true;
  transientRace.values = {{L"A", REG_SZ, BytesFromWString(L"1")}};
  gState = &transientRace;
  Expect(lookout_env::ReadHive(HKEY_CURRENT_USER, lookout_env::kUserKey, "user", true, out, err, kFakeOps),
         "Transient concurrent modification should retry and succeed");
  Expect(transientRace.queryCalls == 4 && out.size() == 1 && transientRace.openHandles == 0, "Retried exactly once");

  // Same-tick count change (unchanged writeTime, changed value count) -> retries and succeeds
  FakeState countRace;
  countRace.changeCountOnVerifyOnce = true;
  countRace.values = {{L"A", REG_SZ, BytesFromWString(L"1")}};
  gState = &countRace;
  Expect(lookout_env::ReadHive(HKEY_CURRENT_USER, lookout_env::kUserKey, "user", true, out, err, kFakeOps),
         "Same-tick value count change should retry and succeed");
  Expect(countRace.queryCalls == 4 && out.size() == 1 && countRace.openHandles == 0, "Retried on count mismatch");

  // Key deleted mid-enumeration -> rejects immediately and closes handle
  FakeState deletedKey;
  deletedKey.enumError = ERROR_KEY_DELETED;
  deletedKey.values = {{L"A", REG_SZ, BytesFromWString(L"1")}};
  gState = &deletedKey;
  Expect(!lookout_env::ReadHive(HKEY_CURRENT_USER, lookout_env::kUserKey, "user", true, out, err, kFakeOps),
         "ERROR_KEY_DELETED mid-enumeration must reject");
  Expect(err.find("error 1018") != std::string::npos && deletedKey.openHandles == 0, "Key deleted error reported and handle closed");

  // Persistent concurrent write -> rejects cleanly after bounded attempts
  FakeState persistentRace;
  persistentRace.mutateAlways = true;
  persistentRace.values = {{L"A", REG_SZ, BytesFromWString(L"1")}};
  gState = &persistentRace;
  Expect(!lookout_env::ReadHive(HKEY_CURRENT_USER, lookout_env::kUserKey, "user", true, out, err, kFakeOps),
         "Persistent concurrent modification must reject");
  Expect(err.find("Concurrent modification") != std::string::npos && persistentRace.openHandles == 0,
         "Concurrent modification error reported and handle closed");
}

}  // namespace

int main() {
  TestStringsAndFiltering();
  TestMissingAndAccessErrors();
  TestInvalidOddBytesAndOversized();
  TestDynamicResizeAndRaces();
  std::cout << "native registry unit tests: ALL PASSED\n";
  return 0;
}
