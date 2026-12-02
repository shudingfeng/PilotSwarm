// ==============================================================================
// PilotSwarm BaseInfra — VNet.
//
// Three subnets:
//   1. AKS subnet — node pool networking (Azure CNI).
//   2. App Gateway subnet — hosts the WAF_v2 Standard_v2 ingress.
//   3. App Gateway Private Link subnet — dedicated subnet for the Private
//      Link Service backing the AppGW private frontend. MUST have
//      `privateLinkServiceNetworkPolicies: 'Disabled'`.
//
// With policyRestricted (AZURE_POLICY_RESTRICTED=true) the VNet also gets `pe-subnet` for
// private endpoints, and each of these four subnets gets its own NSG.
//
// With winWorkersEnabled (WIN_WORKERS_ENABLED=true) it gets `pe-subnet` too
// (its NSG only with policyRestricted), and `win-workers-subnet` for the Windows
// worker VMs: a NAT gateway with a static public IP gives them outbound access
// (a Flexible scale set's VMs have no default outbound access), and its NSG
// keeps them from reaching each other and the rest of the VNet.
//
// With workspaceNfsSubnetsEnabled (WORKSPACES_NFS_SUBNETS=true) it gets the
// managed NFS workspaces' subnets, each with its own NSG: `wswriter-subnet` for
// the workspace writer's node pool, and `nfsdata-pe-subnet` and
// `nfspriv-pe-subnet` for the private endpoints of the data exports and of the
// private export (deploy/providers/azure/managed-workspaces.md). The VNet lists
// its subnets, so a subnet added by hand would be deleted by the next run.
// ==============================================================================

@description('Azure region.')
param location string

@description('Naming prefix (VNet and subnet names derive from this).')
param resourceNamePrefix string

@description('VNet address space.')
param addressSpace string = '10.20.0.0/16'

@description('AKS node subnet prefix.')
param aksSubnetPrefix string = '10.20.0.0/20'

@description('Application Gateway subnet prefix.')
param appGatewaySubnetPrefix string = '10.20.16.0/24'

@description('Application Gateway Private Link subnet prefix (must be distinct from the App Gateway subnet).')
param appGatewayPrivateLinkSubnetPrefix string = '10.20.17.0/24'

@description('Whether to provision a GatewaySubnet (required for the Azure VPN Gateway). False by default — VPN is an additive, optional ingress.')
param vpnGatewayEnabled bool = false

@description('GatewaySubnet prefix. Azure requires this subnet to be literally named "GatewaySubnet"; the name is fixed and not configurable. /27 minimum for VpnGw1+ (RouteBased).')
param gatewaySubnetPrefix string = '10.20.18.0/27'

@description('Azure Private DNS Resolver inbound endpoint subnet prefix. Co-provisioned with the VPN gateway: P2S clients are pushed the resolver inbound IP via `customDnsServers` so they can resolve Private DNS Zones (e.g. dev.pilotswarm.azure.com) through the tunnel. /28 minimum per Microsoft.Network/dnsResolvers contract. Subnet is dedicated and delegated to Microsoft.Network/dnsResolvers — no other resource may live in it.')
param dnsResolverInboundSubnetPrefix string = '10.20.19.0/28'

@description('DNS server IPs to advertise via the VNet `dhcpOptions.dnsServers` block. P2S VPN clients connecting through the gateway inherit these (this is the supported mechanism — the classic `virtualNetworkGateways` resource has no DNS push field of its own). Leave empty for non-VPN stamps so the VNet uses Azure-provided DNS. When VPN is enabled, main.bicep passes the Private DNS Resolver inbound endpoint static IP so clients can resolve Private DNS Zone records through the tunnel.')
param dnsServers array = []

@description('AZURE_POLICY_RESTRICTED profile: add the private endpoint subnet and give the AKS, App Gateway, App Gateway Private Link and private endpoint subnets explicit NSGs. False keeps the VNet unchanged.')
param policyRestricted bool = false

@description('Private endpoint subnet prefix. Created only with policyRestricted.')
param privateEndpointSubnetPrefix string = '10.20.33.0/26'

@description('Windows worker pool: add the private endpoint subnet and the worker subnet with its NAT gateway and NSG. False keeps the VNet unchanged.')
param winWorkersEnabled bool = false

@description('Windows worker subnet prefix. Created only with winWorkersEnabled.')
param winWorkersSubnetPrefix string = '10.20.32.0/24'

@description('The disk controller\'s worker port address: its internal load balancer in the AKS subnet, the only VNet address besides the blob private endpoint that the worker subnet\'s NSG lets the workers reach.')
param diskControllerWorkerPortIp string = '10.20.15.250'

@description('The main storage account\'s blob private endpoint address in pe-subnet, which the worker subnet\'s NSG lets the workers reach on 443.')
param storageBlobPrivateEndpointIp string = '10.20.33.4'

@description('With vpnGatewayEnabled, the VNet\'s DNS server (the Private DNS Resolver\'s inbound endpoint), which the workers then need on port 53.')
param dnsResolverInboundIp string = '10.20.19.4'

@description('With vpnGatewayEnabled, the VPN client address pool. It lies outside the VNet, so the worker subnet\'s NSG denies it separately.')
param vpnClientAddressPool string = '172.16.200.0/24'

@description('Managed NFS workspaces: add the workspace writer\'s node subnet and the private endpoint subnets of the data exports and of the private export, each with its NSG. False keeps the VNet unchanged.')
param workspaceNfsSubnetsEnabled bool = false

@description('Workspace writer node subnet prefix. Created only with workspaceNfsSubnetsEnabled.')
param workspaceWriterSubnetPrefix string = '10.20.34.0/24'

@description('Private endpoint subnet prefix for the data exports (repositories, home and shared). Created only with workspaceNfsSubnetsEnabled.')
param workspaceNfsDataEndpointSubnetPrefix string = '10.20.35.0/28'

@description('Private endpoint subnet prefix for the private export, which only the writer reaches. Created only with workspaceNfsSubnetsEnabled.')
param workspaceNfsPrivateEndpointSubnetPrefix string = '10.20.35.16/28'

var vnetName = '${resourceNamePrefix}-vnet'
var aksSubnetName = 'aks-subnet'
var appGatewaySubnetName = 'appgw-subnet'
var appGatewayPrivateLinkSubnetName = 'appgw-pls-subnet'
var privateEndpointSubnetName = 'pe-subnet'
// Azure requirement: VPN Gateway only attaches to a subnet named exactly
// "GatewaySubnet". Do not parameterise this name.
var gatewaySubnetName = 'GatewaySubnet'
var dnsResolverInboundSubnetName = 'dns-resolver-inbound-subnet'
var winWorkersSubnetName = 'win-workers-subnet'
var workspaceWriterSubnetName = 'wswriter-subnet'
var workspaceNfsDataEndpointSubnetName = 'nfsdata-pe-subnet'
var workspaceNfsPrivateEndpointSubnetName = 'nfspriv-pe-subnet'
var privateEndpointSubnetEnabled = policyRestricted || winWorkersEnabled

// Explicit subnet NSGs (policyRestricted only). A policy-managed subscription's
// network automation may otherwise attach its own NSG to a subnet that has
// none, without the inbound rules App Gateway v2 requires; with these NSGs in
// place it adds its rules to them instead. Apart from the App Gateway rules
// below, Azure's default rules apply.
resource aksSubnetNsg 'Microsoft.Network/networkSecurityGroups@2024-05-01' = if (policyRestricted) {
  name: '${resourceNamePrefix}-${aksSubnetName}-nsg'
  location: location
}

resource appGatewaySubnetNsg 'Microsoft.Network/networkSecurityGroups@2024-05-01' = if (policyRestricted) {
  name: '${resourceNamePrefix}-${appGatewaySubnetName}-nsg'
  location: location
  properties: {
    securityRules: [
      {
        // App Gateway v2 infrastructure traffic; the SKU requires this rule.
        name: 'AllowGatewayManagerInbound'
        properties: {
          priority: 200
          direction: 'Inbound'
          access: 'Allow'
          protocol: 'Tcp'
          sourceAddressPrefix: 'GatewayManager'
          sourcePortRange: '*'
          destinationAddressPrefix: '*'
          destinationPortRange: '65200-65535'
        }
      }
      {
        name: 'AllowAzureLoadBalancerInbound'
        properties: {
          priority: 210
          direction: 'Inbound'
          access: 'Allow'
          protocol: '*'
          sourceAddressPrefix: 'AzureLoadBalancer'
          sourcePortRange: '*'
          destinationAddressPrefix: '*'
          destinationPortRange: '*'
        }
      }
      {
        // Let's Encrypt's HTTP-01 challenge reaches the public frontend on 80.
        name: 'AllowAcmeHttpChallengeInbound'
        properties: {
          priority: 220
          direction: 'Inbound'
          access: 'Allow'
          protocol: 'Tcp'
          sourceAddressPrefix: 'Internet'
          sourcePortRange: '*'
          destinationAddressPrefix: '*'
          destinationPortRange: '80'
        }
      }
    ]
  }
}

resource appGatewayPrivateLinkSubnetNsg 'Microsoft.Network/networkSecurityGroups@2024-05-01' = if (policyRestricted) {
  name: '${resourceNamePrefix}-${appGatewayPrivateLinkSubnetName}-nsg'
  location: location
}

resource privateEndpointSubnetNsg 'Microsoft.Network/networkSecurityGroups@2024-05-01' = if (policyRestricted) {
  name: '${resourceNamePrefix}-${privateEndpointSubnetName}-nsg'
  location: location
}

// ─── Windows worker subnet (winWorkersEnabled only) ───

// Outbound access for the workers: a Flexible scale set's VMs have no default
// outbound access. In zone 1, with the scale set. Its address is one of the
// stamp's egress addresses that the PostgreSQL firewall admits.
resource winWorkersNatIp 'Microsoft.Network/publicIPAddresses@2024-05-01' = if (winWorkersEnabled) {
  name: '${resourceNamePrefix}-win-worker-nat-ip'
  location: location
  zones: [
    '1'
  ]
  sku: {
    name: 'Standard'
  }
  properties: {
    publicIPAllocationMethod: 'Static'
  }
}

resource winWorkersNat 'Microsoft.Network/natGateways@2024-05-01' = if (winWorkersEnabled) {
  name: '${resourceNamePrefix}-win-worker-nat'
  location: location
  zones: [
    '1'
  ]
  sku: {
    name: 'Standard'
  }
  properties: {
    idleTimeoutInMinutes: 4
    publicIpAddresses: [
      {
        id: winWorkersNatIp.id
      }
    ]
  }
}

// The workers accept no connection and reach nothing in the VNet but the
// controller's worker port and the main storage account's blob private
// endpoint. Every worker is an administrator of its own VM, and all of them
// share the scale set's local administrator account, so without these rules
// Azure's default AllowVnetInBound would let one worker reach another, and the
// cluster's pods and nodes. The inbound deny comes at priority 100, ahead of
// the defaults and of any rule that network automation may add at a later
// priority. Rules name address ranges, not the VirtualNetwork service tag.
// DHCP, DNS and IMDS (168.63.129.16, 169.254.169.254) are not subject to NSG
// rules; with the VPN gateway the VNet's DNS is the Private DNS Resolver, so
// the workers then get port 53 to it, and the VPN client pool, outside the
// VNet, is denied too.
var winWorkersNsgRules = concat([
  {
    name: 'DenyAllInboundFirst'
    properties: {
      priority: 100
      direction: 'Inbound'
      access: 'Deny'
      protocol: '*'
      sourceAddressPrefix: '*'
      sourcePortRange: '*'
      destinationAddressPrefix: '*'
      destinationPortRange: '*'
    }
  }
  {
    name: 'AllowDiskControllerOutbound'
    properties: {
      priority: 100
      direction: 'Outbound'
      access: 'Allow'
      protocol: 'Tcp'
      sourceAddressPrefix: '*'
      sourcePortRange: '*'
      destinationAddressPrefix: diskControllerWorkerPortIp
      destinationPortRange: '3003'
    }
  }
  {
    name: 'AllowBlobPrivateEndpointOutbound'
    properties: {
      priority: 105
      direction: 'Outbound'
      access: 'Allow'
      protocol: 'Tcp'
      sourceAddressPrefix: '*'
      sourcePortRange: '*'
      destinationAddressPrefix: storageBlobPrivateEndpointIp
      destinationPortRange: '443'
    }
  }
], vpnGatewayEnabled ? [
  {
    name: 'AllowVnetDnsOutbound'
    properties: {
      priority: 106
      direction: 'Outbound'
      access: 'Allow'
      protocol: '*'
      sourceAddressPrefix: '*'
      sourcePortRange: '*'
      destinationAddressPrefix: dnsResolverInboundIp
      destinationPortRange: '53'
    }
  }
] : [], [
  {
    name: 'DenyVnetOutbound'
    properties: {
      priority: 110
      direction: 'Outbound'
      access: 'Deny'
      protocol: '*'
      sourceAddressPrefix: '*'
      sourcePortRange: '*'
      destinationAddressPrefix: addressSpace
      destinationPortRange: '*'
    }
  }
], vpnGatewayEnabled ? [
  {
    name: 'DenyVpnClientsOutbound'
    properties: {
      priority: 111
      direction: 'Outbound'
      access: 'Deny'
      protocol: '*'
      sourceAddressPrefix: '*'
      sourcePortRange: '*'
      destinationAddressPrefix: vpnClientAddressPool
      destinationPortRange: '*'
    }
  }
] : [])

resource winWorkersSubnetNsg 'Microsoft.Network/networkSecurityGroups@2024-05-01' = if (winWorkersEnabled) {
  name: '${resourceNamePrefix}-${winWorkersSubnetName}-nsg'
  location: location
  properties: {
    securityRules: winWorkersNsgRules
  }
}

// ─── Managed NFS workspace subnets (workspaceNfsSubnetsEnabled only) ───

// The writer's nodes reach both endpoint subnets; Azure's default rules apply.
resource workspaceWriterSubnetNsg 'Microsoft.Network/networkSecurityGroups@2024-05-01' = if (workspaceNfsSubnetsEnabled) {
  name: '${resourceNamePrefix}-${workspaceWriterSubnetName}-nsg'
  location: location
}

// Endpoint network policies are on in both endpoint subnets, so these NSGs
// filter the endpoints' traffic. NFS 4.1 needs TCP 2049 only. Node mounts come
// from the node subnets; pod traffic to the endpoints must be denied in the
// cluster too (managed-workspaces.md, step 2), because it leaves through its
// node's address.
var workspaceNfsDenyOtherVnetRule = {
  name: 'DenyOtherVnetInbound'
  properties: {
    priority: 4000
    direction: 'Inbound'
    access: 'Deny'
    protocol: '*'
    sourceAddressPrefix: 'VirtualNetwork'
    sourcePortRange: '*'
    destinationAddressPrefix: '*'
    destinationPortRange: '*'
  }
}

resource workspaceNfsDataEndpointSubnetNsg 'Microsoft.Network/networkSecurityGroups@2024-05-01' = if (workspaceNfsSubnetsEnabled) {
  name: '${resourceNamePrefix}-${workspaceNfsDataEndpointSubnetName}-nsg'
  location: location
  properties: {
    securityRules: [
      {
        // The workers' and the writer's nodes mount the data exports.
        name: 'AllowNfsFromNodeSubnets'
        properties: {
          priority: 300
          direction: 'Inbound'
          access: 'Allow'
          protocol: 'Tcp'
          sourceAddressPrefixes: [
            aksSubnetPrefix
            workspaceWriterSubnetPrefix
          ]
          sourcePortRange: '*'
          destinationAddressPrefix: workspaceNfsDataEndpointSubnetPrefix
          destinationPortRange: '2049'
        }
      }
      workspaceNfsDenyOtherVnetRule
    ]
  }
}

resource workspaceNfsPrivateEndpointSubnetNsg 'Microsoft.Network/networkSecurityGroups@2024-05-01' = if (workspaceNfsSubnetsEnabled) {
  name: '${resourceNamePrefix}-${workspaceNfsPrivateEndpointSubnetName}-nsg'
  location: location
  properties: {
    securityRules: [
      {
        // Only the writer's nodes mount the private export.
        name: 'AllowNfsFromWriterSubnet'
        properties: {
          priority: 300
          direction: 'Inbound'
          access: 'Allow'
          protocol: 'Tcp'
          sourceAddressPrefix: workspaceWriterSubnetPrefix
          sourcePortRange: '*'
          destinationAddressPrefix: workspaceNfsPrivateEndpointSubnetPrefix
          destinationPortRange: '2049'
        }
      }
      workspaceNfsDenyOtherVnetRule
    ]
  }
}

var baseSubnets = [
  {
    name: aksSubnetName
    properties: union({
      addressPrefix: aksSubnetPrefix
    }, policyRestricted ? {
      networkSecurityGroup: {
        id: aksSubnetNsg.id
      }
    } : {})
  }
  {
    name: appGatewaySubnetName
    properties: union({
      addressPrefix: appGatewaySubnetPrefix
    }, policyRestricted ? {
      networkSecurityGroup: {
        id: appGatewaySubnetNsg.id
      }
    } : {})
  }
  {
    name: appGatewayPrivateLinkSubnetName
    properties: union({
      addressPrefix: appGatewayPrivateLinkSubnetPrefix
      privateLinkServiceNetworkPolicies: 'Disabled'
    }, policyRestricted ? {
      networkSecurityGroup: {
        id: appGatewayPrivateLinkSubnetNsg.id
      }
    } : {})
  }
]

var gatewaySubnetEntry = [
  {
    name: gatewaySubnetName
    properties: {
      addressPrefix: gatewaySubnetPrefix
    }
  }
]

// Private DNS Resolver inbound endpoint subnet. Co-provisioned with the VPN
// gateway because P2S clients cannot reach the Azure-magic DNS IP
// (168.63.129.16) through the tunnel — that IP is only reachable from inside
// Azure VMs. The Resolver inbound endpoint sits on a regular VNet IP that IS
// reachable from P2S clients, and resolves Private DNS Zone records on their
// behalf.
//
// `delegations` is required: Microsoft.Network/dnsResolvers takes exclusive
// ownership of the subnet. No NSG should be applied (the resolver service
// manages its own ingress on UDP/53 + TCP/53).
var dnsResolverInboundSubnetEntry = [
  {
    name: dnsResolverInboundSubnetName
    properties: {
      addressPrefix: dnsResolverInboundSubnetPrefix
      delegations: [
        {
          name: 'Microsoft.Network.dnsResolvers'
          properties: {
            serviceName: 'Microsoft.Network/dnsResolvers'
          }
        }
      ]
    }
  }
]

// Private endpoint subnet (policyRestricted or winWorkersEnabled), after the
// optional VPN subnets so their positions above don't move. Endpoint network
// policies stay off, so its NSG (policyRestricted only) filters no endpoint
// traffic.
var privateEndpointSubnetEntry = [
  {
    name: privateEndpointSubnetName
    properties: union({
      addressPrefix: privateEndpointSubnetPrefix
      privateEndpointNetworkPolicies: 'Disabled'
    }, policyRestricted ? {
      networkSecurityGroup: {
        id: privateEndpointSubnetNsg.id
      }
    } : {})
  }
]

// Windows worker subnet (winWorkersEnabled), last. The workers' NICs join it;
// IP forwarding stays off on them (win-workers.bicep).
var winWorkersSubnetEntry = [
  {
    name: winWorkersSubnetName
    properties: {
      addressPrefix: winWorkersSubnetPrefix
      networkSecurityGroup: {
        id: winWorkersSubnetNsg.id
      }
      natGateway: {
        id: winWorkersNat.id
      }
    }
  }
]

// Managed NFS workspace subnets (workspaceNfsSubnetsEnabled), after the
// Windows worker subnet so no position above moves.
var workspaceNfsSubnetEntries = [
  {
    name: workspaceWriterSubnetName
    properties: {
      addressPrefix: workspaceWriterSubnetPrefix
      networkSecurityGroup: {
        id: workspaceWriterSubnetNsg.id
      }
    }
  }
  {
    name: workspaceNfsDataEndpointSubnetName
    properties: {
      addressPrefix: workspaceNfsDataEndpointSubnetPrefix
      privateEndpointNetworkPolicies: 'Enabled'
      networkSecurityGroup: {
        id: workspaceNfsDataEndpointSubnetNsg.id
      }
    }
  }
  {
    name: workspaceNfsPrivateEndpointSubnetName
    properties: {
      addressPrefix: workspaceNfsPrivateEndpointSubnetPrefix
      privateEndpointNetworkPolicies: 'Enabled'
      networkSecurityGroup: {
        id: workspaceNfsPrivateEndpointSubnetNsg.id
      }
    }
  }
]

var allSubnets = concat(
  baseSubnets,
  vpnGatewayEnabled ? concat(gatewaySubnetEntry, dnsResolverInboundSubnetEntry) : [],
  privateEndpointSubnetEnabled ? privateEndpointSubnetEntry : [],
  winWorkersEnabled ? winWorkersSubnetEntry : [],
  workspaceNfsSubnetsEnabled ? workspaceNfsSubnetEntries : []
)

resource vnet 'Microsoft.Network/virtualNetworks@2024-01-01' = {
  name: vnetName
  location: location
  properties: {
    addressSpace: {
      addressPrefixes: [
        addressSpace
      ]
    }
    // dhcpOptions only emitted when DNS servers are supplied. Empty array
    // would set "no DNS" on the VNet, which is different from "use Azure
    // default" — preserving omission keeps non-VPN stamps unchanged.
    dhcpOptions: empty(dnsServers) ? null : {
      dnsServers: dnsServers
    }
    subnets: allSubnets
  }
}

output vnetId string = vnet.id
output vnetName string = vnet.name
output aksSubnetId string = vnet.properties.subnets[0].id
output aksSubnetName string = aksSubnetName
output appGatewaySubnetId string = vnet.properties.subnets[1].id
output appGatewaySubnetName string = appGatewaySubnetName
output appGatewayPrivateLinkSubnetId string = vnet.properties.subnets[2].id
// GatewaySubnet ID only when VPN ingress is enabled — empty string keeps the
// output shape stable for non-VPN stamps.
output gatewaySubnetId string = vpnGatewayEnabled ? vnet.properties.subnets[3].id : ''
// DNS Resolver inbound subnet — only present when VPN is enabled (the
// resolver is exclusively here to give P2S clients a reachable DNS server).
output dnsResolverInboundSubnetId string = vpnGatewayEnabled ? vnet.properties.subnets[4].id : ''
output dnsResolverInboundSubnetName string = dnsResolverInboundSubnetName
// Private endpoint subnet — with policyRestricted or winWorkersEnabled. By name,
// not position.
output privateEndpointSubnetId string = privateEndpointSubnetEnabled ? '${vnet.id}/subnets/${privateEndpointSubnetName}' : ''
// Windows worker subnet and its NAT gateway's address — winWorkersEnabled only.
output winWorkersSubnetId string = winWorkersEnabled ? '${vnet.id}/subnets/${winWorkersSubnetName}' : ''
output winWorkersSubnetName string = winWorkersSubnetName
output winWorkersNatIpAddress string = winWorkersEnabled ? winWorkersNatIp!.properties.ipAddress : ''
// Managed NFS workspace subnets — workspaceNfsSubnetsEnabled only. By name.
output workspaceWriterSubnetId string = workspaceNfsSubnetsEnabled ? '${vnet.id}/subnets/${workspaceWriterSubnetName}' : ''
output workspaceNfsDataEndpointSubnetId string = workspaceNfsSubnetsEnabled ? '${vnet.id}/subnets/${workspaceNfsDataEndpointSubnetName}' : ''
output workspaceNfsPrivateEndpointSubnetId string = workspaceNfsSubnetsEnabled ? '${vnet.id}/subnets/${workspaceNfsPrivateEndpointSubnetName}' : ''
