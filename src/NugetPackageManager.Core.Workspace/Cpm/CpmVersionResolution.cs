
namespace NugetPackageManager.Core.Workspace.Cpm;

/// <summary>One version line of a package for one target framework.</summary>
public sealed record CpmVersionResolution(
    string PackageId,
    string Tfm,
    string Version,
    string Condition,
    string ConditionLabel,
    bool Matched)
{
    /// <summary>
    /// Every requested target framework that resolved to this version line. Empty when the
    /// frameworks were not supplied, so a caller must not read it as "no framework".
    /// </summary>
    public IReadOnlyList<string> Tfms { get; init; } = [];
}
