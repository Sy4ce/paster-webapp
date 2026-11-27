using System.Globalization;
using Microsoft.AspNetCore.Http.Features;
using Microsoft.AspNetCore.HttpOverrides;
using Microsoft.AspNetCore.StaticFiles;
using Paster;

var options = PasterOptions.FromEnvironment();

// Kestrel bounds the whole request body and multipart framing sits on top of the
// file itself. The ceiling is deliberately generous relative to the per-file cap:
// a body that is rejected by the transport while the client is still writing gets
// a reset connection, so anything up to the ceiling is read and answered with a
// real 413 in JSON. Absurd bodies are still cut off at the socket.
var transportCeiling = Math.Max(options.MaxFileBytes * 4, 16L * 1024 * 1024);
var bodyLimit = transportCeiling + 256 * 1024;

var builder = WebApplication.CreateBuilder(args);

builder.Services.AddSingleton(options);

builder.Services.Configure<FormOptions>(form =>
{
    form.MultipartBodyLengthLimit = transportCeiling;
    form.ValueLengthLimit = 8 * 1024;
    form.MultipartHeadersLengthLimit = 16 * 1024;
});

builder.WebHost.ConfigureKestrel(kestrel => kestrel.Limits.MaxRequestBodySize = bodyLimit);

// App Service hands the listening port over in PORT. Binding it explicitly keeps
// the deployment independent of the platform's default, while local runs (which
// have no PORT) keep using ASPNETCORE_URLS and launchSettings.json.
if (int.TryParse(Environment.GetEnvironmentVariable("PORT"), out var platformPort) && platformPort > 0)
{
    builder.WebHost.UseUrls($"http://0.0.0.0:{platformPort}");
}

var app = builder.Build();

// App Service terminates TLS in front of the app: without forwarded headers the
// request looks like plain HTTP.
var forwarded = new ForwardedHeadersOptions
{
    ForwardedHeaders = ForwardedHeaders.XForwardedFor | ForwardedHeaders.XForwardedProto,
};
forwarded.KnownIPNetworks.Clear();
forwarded.KnownProxies.Clear();
app.UseForwardedHeaders(forwarded);

app.Use(async (context, next) =>
{
    try
    {
        await next();
    }
    catch (BadHttpRequestException ex) when (ex.StatusCode == StatusCodes.Status413PayloadTooLarge && !context.Response.HasStarted)
    {
        await WriteProblemAsync(context, StatusCodes.Status413PayloadTooLarge,
            $"文件超过 {Human(options.MaxFileBytes)} 上限。");
    }
    catch (Exception ex) when (!context.Response.HasStarted)
    {
        app.Logger.LogError(ex, "Unhandled error while handling {Method} {Path}.",
            context.Request.Method, context.Request.Path);
        await WriteProblemAsync(context, StatusCodes.Status500InternalServerError, "服务器出错了，请稍后再试。");
    }
});

// The shell is served no-store, so a heuristically cached app.css or app.js would
// pair a fresh page with stale styling. no-cache forces a revalidation on every
// load; the ETag still turns unchanged files into 304s.
app.UseStaticFiles(new StaticFileOptions
{
    OnPrepareResponse = context => context.Context.Response.Headers.CacheControl = "no-cache",
});

// An explicit route for the shell: with a catch-all fallback endpoint registered,
// the request already has an endpoint by the time middleware runs, which disables
// UseDefaultFiles' rewrite of "/" to "/index.html".
app.MapGet("/", (HttpContext context, IWebHostEnvironment environment) =>
{
    var shell = environment.WebRootFileProvider.GetFileInfo("index.html");
    if (!shell.Exists)
    {
        return Results.Content(NoPage, "text/html; charset=utf-8", statusCode: StatusCodes.Status404NotFound);
    }

    context.Response.Headers.CacheControl = "no-store";
    return Results.Stream(shell.CreateReadStream(), "text/html; charset=utf-8", enableRangeProcessing: false);
});

app.MapGet("/api/health", (PasterOptions config) => Results.Json(new
{
    status = "ok",
    maxFileBytes = config.MaxFileBytes,
    maxSegments = PasterOptions.MaxSegments,
}));

// Encodes the uploaded projection to Base64. Splitting into segments happens in
// the browser so the visitor can re-cut the string without uploading again; the
// server's only job is to hand back the exact Base64 of the file bytes.
app.MapPost("/api/encode", async (HttpContext context, PasterOptions config, CancellationToken cancellationToken) =>
{
    if (!context.Request.HasFormContentType)
    {
        return Problem(StatusCodes.Status400BadRequest, "请求必须是 multipart/form-data 上传。");
    }

    IFormCollection form;
    try
    {
        form = await context.Request.ReadFormAsync(cancellationToken);
    }
    catch (Exception ex) when (ex is InvalidDataException or BadHttpRequestException)
    {
        return Problem(StatusCodes.Status413PayloadTooLarge, $"文件超过 {Human(config.MaxFileBytes)} 上限。");
    }

    var upload = form.Files["file"] ?? form.Files.FirstOrDefault();
    if (upload is null || upload.Length == 0)
    {
        return Problem(StatusCodes.Status400BadRequest, "没有收到文件，请选择一个非空文件。");
    }

    var name = DisplayName(upload.FileName);
    if (!name.EndsWith(".litematic", StringComparison.OrdinalIgnoreCase))
    {
        return Problem(StatusCodes.Status400BadRequest, "只支持 .litematic 投影文件。");
    }

    if (upload.Length > config.MaxFileBytes || upload.Length > int.MaxValue)
    {
        return Problem(StatusCodes.Status413PayloadTooLarge,
            $"文件 {Human(upload.Length)} 超过 {Human(config.MaxFileBytes)} 上限。");
    }

    byte[] bytes;
    try
    {
        bytes = new byte[(int)upload.Length];
        await using var stream = upload.OpenReadStream();
        await stream.ReadExactlyAsync(bytes, cancellationToken);
    }
    catch (Exception ex) when (ex is IOException or InvalidDataException)
    {
        return Problem(StatusCodes.Status400BadRequest, "读取文件失败，请重新上传。");
    }

    var base64 = Convert.ToBase64String(bytes);

    return Results.Json(new
    {
        name,
        size = bytes.Length,
        base64,
        base64Length = base64.Length,
        maxSegments = PasterOptions.MaxSegments,
    });
});

app.MapFallback((HttpContext context) => context.Request.Path.StartsWithSegments("/api")
    ? Results.Json(new { error = "没有这个接口。" }, statusCode: StatusCodes.Status404NotFound)
    : Results.Content(NoPage, "text/html; charset=utf-8", statusCode: StatusCodes.Status404NotFound));

app.Logger.LogInformation(
    "paster ready — max {MaxFile} per file, {MaxSegments} segments.",
    Human(options.MaxFileBytes), PasterOptions.MaxSegments);

app.Run();

static IResult Problem(int statusCode, string message) => Results.Json(new { error = message }, statusCode: statusCode);

static async Task WriteProblemAsync(HttpContext context, int statusCode, string message)
{
    if (context.Response.HasStarted)
    {
        return;
    }

    context.Response.Clear();
    context.Response.StatusCode = statusCode;
    await context.Response.WriteAsJsonAsync(new { error = message });
}

static string Human(long bytes) => bytes switch
{
    >= 1024 * 1024 => string.Create(CultureInfo.InvariantCulture, $"{bytes / 1048576.0:0.#} MiB"),
    >= 1024 => string.Create(CultureInfo.InvariantCulture, $"{bytes / 1024.0:0.#} KiB"),
    _ => string.Create(CultureInfo.InvariantCulture, $"{bytes} B"),
};

/// <summary>Keeps the client-supplied name as a label only — never as a path.</summary>
static string DisplayName(string? raw)
{
    var name = (raw ?? string.Empty).Replace('\\', '/');
    var slash = name.LastIndexOf('/');
    if (slash >= 0)
    {
        name = name[(slash + 1)..];
    }

    name = new string(name.Where(c => !char.IsControl(c)).ToArray()).Trim();
    return name.Length == 0 ? "projection.litematic" : name[..Math.Min(name.Length, 180)];
}

partial class Program
{
    // Shared chrome for the dead-end page, kept inline so the app has no runtime
    // dependency on anything outside this repository.
    private const string PageShell = """
        <!doctype html>
        <html lang="zh-CN">
        <head>
          <meta charset="utf-8">
          <meta name="viewport" content="width=device-width, initial-scale=1">
          <title>{0} · 投影加载器</title>
          <link rel="stylesheet" href="/app.css">
        </head>
        <body class="page--dead">
          <main class="dead">
            <p class="dead-stamp">{0}</p>
            <h1 class="dead-title">{1}</h1>
            <p class="dead-body">{2}</p>
            <a class="dead-link" href="/">去拆一个投影</a>
          </main>
        </body>
        </html>
        """;

    private static readonly string NoPage = string.Format(
        CultureInfo.InvariantCulture, PageShell, "查无此页", "这里没有东西",
        "这个地址不对。投影转换的入口在首页。");
}
