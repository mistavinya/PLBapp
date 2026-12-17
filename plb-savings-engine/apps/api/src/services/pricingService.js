// AWS Price List (Pricing) API — On-Demand and Reserved Instance rates per instance.
//
// Validated for real on 16 Dec against this account (profile plb-web, ap-south-1): a query
// for t3a.micro / "Asia Pacific (Singapore)" / Linux returned an OnDemand rate of
// $0.0118/hr — an exact match to the rate already on the sample bill.
//
// Known simplification (documented in HANDOVER.md): this uses EC2 **Reserved Instance**
// pricing (terms.Reserved, "No Upfront", "standard" offering class) as the 1yr/3yr rate,
// not Compute Savings Plans. The Price List Query API doesn't expose arbitrary
// instance/region Savings Plan rates the way it does RI rates, and No-Upfront-Standard RI
// pricing is a close, real proxy for the discount level a Savings Plan would give. Revisit
// if exact Savings Plan rates become a hard requirement.
//
// The Pricing API's "location" attribute uses human-readable region names (e.g.
// "Asia Pacific (Singapore)") — conveniently, that's exactly the format billParserService
// already extracts from the bill's region header rows, so no region-code mapping is needed.

import { PricingClient, GetProductsCommand } from "@aws-sdk/client-pricing";

// Pricing API is only served from us-east-1 or ap-south-1, regardless of the resource's own region.
const client = new PricingClient({ region: "ap-south-1" });

const cache = new Map();

function cacheKey({ instanceType, region, operatingSystem, preInstalledSw }) {
  return [instanceType, region, operatingSystem, preInstalledSw].join("|");
}

/**
 * @param {{ instanceType: string, region: string, resourceType: string }} item
 * @returns {Promise<{ onDemandRate: number|null, oneYrRate: number|null, threeYrRate: number|null }>}
 */
export async function getRatesForLineItem(item) {
  const operatingSystem = item.resourceType === "ec2-windows-sql" ? "Windows" : item.resourceType === "ec2-windows" ? "Windows" : "Linux";
  const preInstalledSw = item.resourceType === "ec2-windows-sql" ? "SQL Std" : "NA";

  const key = cacheKey({ instanceType: item.instanceType, region: item.region, operatingSystem, preInstalledSw });
  if (cache.has(key)) return cache.get(key);

  const result = await fetchRates({ instanceType: item.instanceType, region: item.region, operatingSystem, preInstalledSw });
  cache.set(key, result);
  return result;
}

async function fetchRates({ instanceType, region, operatingSystem, preInstalledSw }) {
  const filters = [
    { Type: "TERM_MATCH", Field: "instanceType", Value: instanceType },
    { Type: "TERM_MATCH", Field: "location", Value: region },
    { Type: "TERM_MATCH", Field: "operatingSystem", Value: operatingSystem },
    { Type: "TERM_MATCH", Field: "tenancy", Value: "Shared" },
    { Type: "TERM_MATCH", Field: "preInstalledSw", Value: preInstalledSw },
    { Type: "TERM_MATCH", Field: "capacitystatus", Value: "Used" },
  ];

  let resp;
  try {
    resp = await client.send(new GetProductsCommand({ ServiceCode: "AmazonEC2", Filters: filters }));
  } catch (err) {
    console.error(`Pricing API error for ${instanceType}/${region}/${operatingSystem}:`, err.message);
    return { onDemandRate: null, oneYrRate: null, threeYrRate: null };
  }

  const entry = (resp.PriceList || [])[0];
  if (!entry) {
    console.warn(`No pricing found for ${instanceType} in ${region} (${operatingSystem}, ${preInstalledSw})`);
    return { onDemandRate: null, oneYrRate: null, threeYrRate: null };
  }

  // PriceList entries come back as the SDK's LazyJsonString wrapper, not a plain string —
  // typeof reports "object", but .toString() gives the real JSON text. Verified for real
  // against this account's Pricing API on 16 Dec.
  const product = JSON.parse(entry.toString());
  const terms = product.terms || {};

  const onDemandRate = extractOnDemandRate(terms.OnDemand);
  const oneYrRate = extractReservedRate(terms.Reserved, "1yr");
  const threeYrRate = extractReservedRate(terms.Reserved, "3yr");

  return { onDemandRate, oneYrRate, threeYrRate };
}

function extractOnDemandRate(onDemandTerms) {
  if (!onDemandTerms) return null;
  for (const offer of Object.values(onDemandTerms)) {
    for (const dim of Object.values(offer.priceDimensions || {})) {
      const rate = parseFloat(dim.pricePerUnit?.USD);
      if (!Number.isNaN(rate)) return rate;
    }
  }
  return null;
}

/** Prefers "No Upfront, standard"; falls back to "No Upfront, convertible" if standard isn't offered. */
function extractReservedRate(reservedTerms, leaseLength) {
  if (!reservedTerms) return null;

  const findRate = (offeringClass) => {
    for (const offer of Object.values(reservedTerms)) {
      const attrs = offer.termAttributes || {};
      if (attrs.LeaseContractLength !== leaseLength || attrs.PurchaseOption !== "No Upfront" || attrs.OfferingClass !== offeringClass) {
        continue;
      }
      for (const dim of Object.values(offer.priceDimensions || {})) {
        if (dim.unit === "Hrs") {
          const rate = parseFloat(dim.pricePerUnit?.USD);
          if (!Number.isNaN(rate)) return rate;
        }
      }
    }
    return null;
  };

  return findRate("standard") ?? findRate("convertible");
}
