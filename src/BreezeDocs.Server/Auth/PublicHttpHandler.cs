using System.Net;
using System.Net.Sockets;

namespace BreezeDocs.Server.Auth;

/// <summary>
/// For fetching an address that a stranger chose. Only connects to public IP addresses, so it
/// can't be used to reach this machine, its network or a cloud metadata service (SSRF). It
/// connects to the address it checked, so a second DNS answer can't replace it.
/// </summary>
public static class PublicHttpHandler
{
    private static readonly IPNetwork[] NonPublic =
    [
        .. new[]
        {
            // IPv4: "this" network, private, carrier NAT, loopback, link-local, protocol
            // assignments, documentation, 6to4 relays, benchmarking, multicast and reserved.
            "0.0.0.0/8", "10.0.0.0/8", "100.64.0.0/10", "127.0.0.0/8", "169.254.0.0/16",
            "172.16.0.0/12", "192.0.0.0/24", "192.0.2.0/24", "192.88.99.0/24", "192.168.0.0/16",
            "198.18.0.0/15", "198.51.100.0/24", "203.0.113.0/24", "224.0.0.0/4", "240.0.0.0/4",
            // IPv6: Teredo and other protocol assignments, documentation, and 6to4. Everything
            // outside 2000::/3 is refused below.
            "2001::/23", "2001:db8::/32", "2002::/16", "3fff::/20",
        }.Select(IPNetwork.Parse),
    ];

    private static readonly IPNetwork GlobalUnicastV6 = IPNetwork.Parse("2000::/3");

    public static SocketsHttpHandler Create() => new()
    {
        AllowAutoRedirect = false,
        // A proxy would make the connection instead, and skip the check.
        UseProxy = false,
        UseCookies = false,
        ConnectTimeout = TimeSpan.FromSeconds(5),
        ConnectCallback = async (context, cancellationToken) =>
        {
            var addresses = await Dns.GetHostAddressesAsync(context.DnsEndPoint.Host, cancellationToken);
            if (addresses.Length == 0 || !Array.TrueForAll(addresses, IsPublic))
                throw new HttpRequestException($"{context.DnsEndPoint.Host} does not have a public address.");

            var socket = new Socket(SocketType.Stream, ProtocolType.Tcp) { NoDelay = true };
            try
            {
                await socket.ConnectAsync(addresses, context.DnsEndPoint.Port, cancellationToken);
                return new NetworkStream(socket, ownsSocket: true);
            }
            catch
            {
                socket.Dispose();
                throw;
            }
        },
    };

    public static bool IsPublic(IPAddress address)
    {
        if (address.IsIPv4MappedToIPv6)
            address = address.MapToIPv4();
        if (address.AddressFamily == AddressFamily.InterNetworkV6 && !GlobalUnicastV6.Contains(address))
            return false;
        return !Array.Exists(NonPublic, network => network.Contains(address));
    }
}
