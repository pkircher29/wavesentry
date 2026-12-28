// Windows rendering endpoints only. stdout is either a JSON device list or
// raw stereo s16le PCM for the same meter, splitter and writer as other inputs.
#include <windows.h>
#include <audioclient.h>
#include <mmdeviceapi.h>
#include <functiondiscoverykeys_devpkey.h>
#include <wrl/client.h>
#include <algorithm>
#include <cstdint>
#include <cstdio>
#include <memory>
#include <stdexcept>
#include <string>
#include <vector>

using Microsoft::WRL::ComPtr;

namespace {
void check(HRESULT result, const char* action) {
    if (FAILED(result)) {
        char text[200];
        std::snprintf(text, sizeof(text), "%s failed (0x%08lX)", action, static_cast<unsigned long>(result));
        throw std::runtime_error(text);
    }
}

std::wstring endpointId(IMMDevice* endpoint) {
    LPWSTR value = nullptr;
    check(endpoint->GetId(&value), "GetId");
    const std::unique_ptr<wchar_t, decltype(&CoTaskMemFree)> owned(value, CoTaskMemFree);
    return std::wstring(value);
}

std::wstring friendlyName(IMMDevice* endpoint) {
    ComPtr<IPropertyStore> props;
    PROPVARIANT value{};
    std::wstring name;
    if (SUCCEEDED(endpoint->OpenPropertyStore(STGM_READ, &props)) &&
        SUCCEEDED(props->GetValue(PKEY_Device_FriendlyName, &value)) &&
        value.vt == VT_LPWSTR && value.pwszVal) {
        name = value.pwszVal;
    }
    PropVariantClear(&value);
    return name.empty() ? L"Playback device" : name;
}

// Escape even quotes, line breaks and control characters in user-renamed devices.
std::string jsonString(const std::wstring& s) {
    const int length = WideCharToMultiByte(CP_UTF8, 0, s.c_str(), -1, nullptr, 0, nullptr, nullptr);
    if (length <= 0) throw std::runtime_error("Invalid endpoint name");
    std::string utf8(length, '\0');
    WideCharToMultiByte(CP_UTF8, 0, s.c_str(), -1, utf8.data(), length, nullptr, nullptr);
    utf8.pop_back();
    std::string json = "\"";
    for (unsigned char c : utf8) {
        if (c < 32) {
            char escape[7];
            std::snprintf(escape, sizeof(escape), "\\u%04x", static_cast<unsigned>(c));
            json += escape;
        } else {
            if (c == '"' || c == '\\') json += '\\';
            json += static_cast<char>(c);
        }
    }
    return json + '"';
}

void listOutputs(IMMDeviceEnumerator* enumerator) {
    ComPtr<IMMDeviceCollection> devices;
    check(enumerator->EnumAudioEndpoints(eRender, DEVICE_STATE_ACTIVE, &devices), "Enumerate playback devices");
    ComPtr<IMMDevice> primary;
    std::wstring defaultId;
    if (SUCCEEDED(enumerator->GetDefaultAudioEndpoint(eRender, eConsole, &primary))) {
        defaultId = endpointId(primary.Get());
    }
    UINT count = 0;
    check(devices->GetCount(&count), "GetCount");
    std::string json = "[";
    for (UINT i = 0; i < count; ++i) {
        ComPtr<IMMDevice> device;
        if (FAILED(devices->Item(i, &device))) continue;
        const auto id = endpointId(device.Get());
        if (json.size() > 1) json += ',';
        json += "{\"id\":" + jsonString(id) + ",\"name\":" + jsonString(friendlyName(device.Get())) +
                ",\"isDefault\":" + (id == defaultId ? "true" : "false") + "}";
    }
    std::puts((json + "]").c_str());
}

constexpr DWORD sampleRate = 44100;
constexpr WORD frameBytes = 4;

void writeBytes(const BYTE* data, DWORD bytes) {
    const auto out = GetStdHandle(STD_OUTPUT_HANDLE);
    while (bytes) {
        DWORD written = 0;
        if (!WriteFile(out, data, bytes, &written, nullptr) || !written)
            throw std::runtime_error("Recorder pipe closed");
        bytes -= written;
        data += written;
    }
}

void writeSilence(ULONGLONG frames) {
    static constexpr DWORD chunk = sampleRate / 100;
    static const BYTE silence[chunk * frameBytes]{};
    while (frames) {
        const auto n = static_cast<DWORD>(std::min<ULONGLONG>(frames, chunk));
        writeBytes(silence, n * frameBytes);
        frames -= n;
    }
}

ULONGLONG time100ns() {
    static const auto frequency = [] {
        LARGE_INTEGER freq;
        QueryPerformanceFrequency(&freq);
        return static_cast<ULONGLONG>(freq.QuadPart);
    }();
    LARGE_INTEGER now;
    QueryPerformanceCounter(&now);
    const auto ticks = static_cast<ULONGLONG>(now.QuadPart);
    return (ticks / frequency) * 10000000 + (ticks % frequency) * 10000000 / frequency;
}

// WASAPI may stop delivering packets while no app is playing. Keep manual
// durations and the silence detector running, without opening a playback stream.
// Leave headroom for normal scheduling jitter. Never trim a real sample.
class GapFiller {
    ULONGLONG lastEnd = time100ns();
    ULONGLONG filled = 0;

    void fillUntil(ULONGLONG when) {
        if (when <= lastEnd) return;
        const auto elapsed = when - lastEnd;
        if (elapsed > filled * 10000000 / sampleRate + 50000000)
            throw std::runtime_error("Audio clock interrupted. Reopen the playback device");
        const auto expected = elapsed * sampleRate / 10000000;
        if (expected > filled) {
            writeSilence(expected - filled);
            filled = expected;
        }
    }
public:
    void idle() {
        const auto now = time100ns();
        if (now > lastEnd + 750000) fillUntil(now - 300000);
    }
    void packet(UINT32 frames, DWORD flags, ULONGLONG stamp) {
        const auto duration = static_cast<ULONGLONG>(frames) * 10000000 / sampleRate;
        const auto now = time100ns();
        if (!stamp || (flags & AUDCLNT_BUFFERFLAGS_TIMESTAMP_ERROR) ||
            stamp > now + 1000000 || now > stamp + 10000000)
            stamp = now - duration;
        if (filled || stamp > lastEnd + 400000) fillUntil(stamp);
        lastEnd = stamp + duration;
        filled = 0;
    }
};

void openOutput(IMMDeviceEnumerator* enumerator, const wchar_t* id, bool probe) {
    ComPtr<IMMDevice> device;
    check(enumerator->GetDevice(id, &device), "Find playback device");
    ComPtr<IMMEndpoint> endpoint;
    check(device.As(&endpoint), "Get endpoint");
    EDataFlow flow = eAll;
    check(endpoint->GetDataFlow(&flow), "Get endpoint type");
    if (flow != eRender) throw std::runtime_error("Select a playback device");

    ComPtr<IAudioClient> client;
    check(device->Activate(__uuidof(IAudioClient), CLSCTX_ALL, nullptr, &client), "Activate playback endpoint");
    // Ask the Windows audio engine for high-quality PCM conversion. Do not
    // change the endpoint's sample rate, speaker layout, routing or level.
    WAVEFORMATEX format{ WAVE_FORMAT_PCM, 2, sampleRate, sampleRate * frameBytes, frameBytes, 16, 0 };
    constexpr DWORD flags = AUDCLNT_STREAMFLAGS_LOOPBACK | AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM |
                            AUDCLNT_STREAMFLAGS_SRC_DEFAULT_QUALITY;
    check(client->Initialize(AUDCLNT_SHAREMODE_SHARED, flags, 2500000, 0, &format, nullptr),
          "Initialize output capture");
    ComPtr<IAudioCaptureClient> capture;
    check(client->GetService(IID_PPV_ARGS(&capture)), "Get loopback capture service");
    if (probe) return; // No Start or audio reads during a capability check.

    std::vector<BYTE> packet;
    check(client->Start(), "Start output capture");
    GapFiller clock;
    for (;;) {
        UINT32 frames = 0;
        check(capture->GetNextPacketSize(&frames), "Read playback device");
        if (!frames) {
            clock.idle();
            Sleep(5);
            continue;
        }
        BYTE* data = nullptr;
        DWORD packetFlags = 0;
        UINT64 timestamp = 0;
        check(capture->GetBuffer(&data, &frames, &packetFlags, nullptr, &timestamp), "Get audio packet");
        if (!frames) continue;
        const bool silent = (packetFlags & AUDCLNT_BUFFERFLAGS_SILENT) != 0;
        if (!silent) packet.assign(data, data + frames * frameBytes);
        check(capture->ReleaseBuffer(frames), "Release audio packet");
        clock.packet(frames, packetFlags, timestamp);
        if (silent) writeSilence(frames);
        else writeBytes(packet.data(), frames * frameBytes);
    }
}
} // namespace

int wmain(int argc, wchar_t** argv) {
    const auto initialized = CoInitializeEx(nullptr, COINIT_MULTITHREADED);
    int code = 0;
    try {
        check(initialized, "Initialize COM");
        ComPtr<IMMDeviceEnumerator> enumerator;
        check(CoCreateInstance(__uuidof(MMDeviceEnumerator), nullptr, CLSCTX_ALL,
                               IID_PPV_ARGS(&enumerator)), "Open audio devices");
        if (argc == 2 && !wcscmp(argv[1], L"--list")) {
            listOutputs(enumerator.Get());
        } else if (argc == 3 && (!wcscmp(argv[1], L"--probe") || !wcscmp(argv[1], L"--capture"))) {
            openOutput(enumerator.Get(), argv[2], !wcscmp(argv[1], L"--probe"));
        } else {
            throw std::runtime_error("Expected --list, --probe ID or --capture ID");
        }
    } catch (const std::exception& ex) {
        std::fprintf(stderr, "%s\n", ex.what());
        code = 1;
    }
    if (SUCCEEDED(initialized)) CoUninitialize();
    return code;
}
