using System.Globalization;

namespace Paster;

/// <summary>
/// Runtime configuration, read from PASTER_* environment variables. The site no
/// longer keeps uploads on disk, so the only knob is the per-file ceiling; the
/// sixteen-segment cap is a product invariant shared with the browser.
/// </summary>
public sealed class PasterOptions
{
    public const long DefaultMaxFileBytes = 1024 * 1024;            // 1 MiB
    public const int MaxSegments = 16;

    public long MaxFileBytes { get; init; } = DefaultMaxFileBytes;

    public static PasterOptions FromEnvironment() => new()
    {
        MaxFileBytes = ReadLong("PASTER_MAX_FILE_BYTES", DefaultMaxFileBytes),
    };

    private static long ReadLong(string name, long fallback)
    {
        var raw = Environment.GetEnvironmentVariable(name);
        return long.TryParse(raw, NumberStyles.Integer, CultureInfo.InvariantCulture, out var value) && value > 0
            ? value
            : fallback;
    }
}
