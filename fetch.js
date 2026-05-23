import fetchRetry from "@adobe/node-fetch-retry";
import { mkdir, stat, writeFile } from "fs/promises";
import PQueue from "p-queue";
import path from "path";
import chunk from "chunk";
import prettyMilliseconds from "pretty-ms";
import { FindImages, GetStoreLink } from "./helpers.js";

import GUID_LIST from "./meta/guids.json";
import REGION_LIST from "./meta/regions.json";
import LIST_URLS from "./meta/urls.json";

const COMPAT_LIST_REGEX = {
  XBOXOG: /(?:gameidarrays\["xboxog"\]\s?=\s?)(\[.*\])/gi,
  XBOX360: /(?:gameidarrays\["xbox360"\]\s?=\s?)(\[.*\])/gi,
};

const PUB_DIR = "./publish";

const OP_START = performance.now();

try {
  await stat(PUB_DIR);
} catch {
  await mkdir(PUB_DIR);
}

const queue = new PQueue({
  autoStart: true,
  concurrency: 1,
  intervalCap: 1,
  interval: 50,
});

const fetch = (url) =>
  fetchRetry(url, {
    retryOptions: {
      retryMaxDuration: 15_000,
      retryInitialDelay: 0,
      retryBackoff: 1,
      retryOnHttpError(error) {
        console.error(`Fetch error: ${error.stack ?? error}`);
        return true;
      },
    },
  });

const compatList = {
  xboxOG: [],
  xbox360: [],
};

const regions = {};
const idsToFetch = {};

{
  console.log("-- COMPAT LIST --");
  const req = await fetch(LIST_URLS.compat);
  const data = await req.text();

  const ogList = COMPAT_LIST_REGEX.XBOXOG.exec(data)[1];
  if (ogList != null) {
    try {
      compatList.xboxOG = JSON.parse(ogList);
      console.log(`- Found ${compatList.xboxOG.length} XboxOG ids`);
    } catch (error) {
      console.error(
        `! Cannot get XboxOG games id list: ${error.stack ?? error}`,
      );
    }
  }

  const x360List = COMPAT_LIST_REGEX.XBOX360.exec(data)[1];
  if (x360List != null) {
    try {
      compatList.xbox360 = JSON.parse(x360List);
      console.log(`- Found ${compatList.xbox360.length} Xbox360 ids`);
    } catch (error) {
      console.error(
        `! Cannot get Xbox360 games id list: ${error.stack ?? error}`,
      );
    }
  }

  const filename = `compat.json`;
  console.log(`+ Writing compat data to ${filename}`);

  await writeFile(
    path.join(PUB_DIR, filename),
    JSON.stringify({ updated: Date.now(), list: compatList }),
  );
}

console.log("-- CHANNELS DATA --");

Object.entries(REGION_LIST).forEach((region) => {
  regions[region[1]] ??= {};

  Object.entries(GUID_LIST).forEach((cat) => {
    cat[1].split(",").forEach((guid) =>
      queue.add(async function () {
        console.log(`- Getting ${cat[0]} GUIDs for ${region[1]} market.`);

        const jsonData = await fetch(
          `https://catalog.gamepass.com/sigls/v2?id=${guid}&language=${region[0]}&market=${region[1]}`,
        );
        const data = await jsonData.json();
        if (!Array.isArray(data))
          throw new Error(`${cat[0]} sigl data is not an array!`);

        regions[region[1]][cat[0]] ??= [];
        regions[region[1]][cat[0]] = [
          ...regions[region[1]][cat[0]],
          ...data.filter((d) => d.id != null).map((d) => d.id),
        ];
      }),
    );
  });

  queue.add(async function () {
    const list = [
      ...new Set(
        Object.entries(regions[region[1]])
          .filter((cat) => cat[0].startsWith("subsxgpchannel")) // use only game pass channels
          .flat(2),
      ),
    ];
    idsToFetch[region[1]] = chunk(list, 20);

    console.log(`- Found ${list.length} unique ids for ${region[0]} market.`);

    const filename = `${region[1].toLocaleLowerCase()}.sig.json`;
    console.log(`+ Writing sig data to ${filename}`);

    await writeFile(
      path.join(PUB_DIR, filename),
      JSON.stringify({ updated: Date.now(), list: regions[region[1]] }),
    );
  });
});

queue.add(function () {
  console.log("-- GAMES DATA --");

  Object.entries(REGION_LIST).forEach((region) => {
    const MARKET_NAME = region[1];
    const games = new Map();

    idsToFetch[region[1]].forEach((ids, n) => {
      queue.add(async function () {
        console.log(
          `- Getting games data chunk ${n + 1}/${
            idsToFetch[region[1]].length
          } for ${MARKET_NAME} market.`,
        );

        const url = `https://displaycatalog.mp.microsoft.com/v7.0/products?market=${MARKET_NAME}&languages=${
          region[0]
        }&bigIds=${ids.join(",")}`;

        const req = await fetch(url);
        const data = await req.json(); // { Products: {}[] }

        if (!Array.isArray(data?.Products))
          throw new Error(
            `No array available at chunk ${n + 1}/${
              idsToFetch[MARKET_NAME].length
            } for ${MARKET_NAME} market.`,
          );

        data.Products.forEach((prod) => {
          if (games.has(prod.ProductId)) return;
          const game = {
            id: prod.ProductId,
            meta: {
              developer: prod.LocalizedProperties[0]?.DeveloperName,
              publisher: prod.LocalizedProperties[0]?.PublisherName,
              images: FindImages(
                prod.LocalizedProperties[0]?.Images,
                "BoxArt",
                "BrandedKeyArt",
                "Poster",
              ),
              title: prod.LocalizedProperties[0]?.ProductTitle,
              titleShort: prod.LocalizedProperties[0]?.ShortTitle,
              titleSort: prod.LocalizedProperties[0]?.SortTitle,
              description: prod.LocalizedProperties[0]?.ProductDescription,
            },
            market: {
              minAge: prod.MarketProperties[0]?.MinimumUserAge,
              releaseDate: prod.MarketProperties[0]?.OriginalReleaseDate,
              storeLink: GetStoreLink(
                prod.ProductId,
                prod.LocalizedProperties[0]?.ProductTitle ?? "",
                region[0],
              ),
              isPurchasable: false,
            },
            props: {
              features: prod.Properties?.Attributes,
              categories: prod.Properties?.Categories,
              flags: {
                isDemo: !!prod.Properties?.isDemo,
                hasDLC: !!prod.Properties?.HasAddOns,
                requireGold: !!prod.Properties?.XboxLiveGoldRequired,
                isEATrial: false,
              },
              platform: {
                pc: false,
                xbox: false,
                cloud: false,

                xboxOG: false,
                x360: false,
                xOne: false,
                xSeries: false,

                optimized: prod.Properties?.XboxConsoleGenOptimized,
                compatible: prod.Properties?.XboxConsoleGenCompatible,
                unknown: [],
              },
              subscription: {
                eaPlay: false,
                ubisoftConnect: false,
              },
            },
            type: prod.ProductType,
          };

          prod.DisplaySkuAvailabilities.forEach((sku) => {
            sku.Availabilities.forEach((av, i) => {
              if (av.Actions.includes("Purchase")) {
                game.market.isPurchasable = true;

                // getting platforms
                av.Conditions.ClientConditions.AllowedPlatforms.forEach(
                  (plat) => {
                    switch (plat.PlatformName) {
                      case "Windows.Xbox":
                        game.props.platform.xbox = true;
                        break;
                      case "Windows.Desktop":
                        game.props.platform.pc = true;
                        break;
                      case "Windows.8828080":
                        game.props.platform.andromeda = true;
                        // see: https://betawiki.net/wiki/Windows_Andromeda_OS
                        break;
                      default:
                        console.warn(
                          "Unknown platform",
                          plat.PlatformName,
                          `for ${prod.ProductId}`,
                        );
                        game.props.platform.unknown ??= [];
                        game.props.platform.unknown.push(plat.PlatformName);
                    }
                  },
                );
              }
            });
          });

          if (game.props.platform.xbox) {
            if (prod.Properties.XboxConsoleGenCompatible == null) {
              game.props.platform.xone = true;
              game.props.platform.xseries = true;
            } else if (prod.Properties.XboxConsoleGenCompatible == null) {
              game.props.platform.xone = true;
            } else if (prod.Properties.XboxConsoleGenCompatible.length == 2) {
              game.props.platform.xone = true;
              game.props.platform.xseries = true;
            } else if (
              prod.Properties.XboxConsoleGenCompatible[0] == "ConsoleGen8" &&
              prod.Properties.XboxConsoleGenCompatible.length == 1
            ) {
              game.props.platform.xone = true;
              game.props.platform.xseries = false;
            } else if (
              prod.Properties.XboxConsoleGenCompatible[0] == "ConsoleGen9" &&
              prod.Properties.XboxConsoleGenCompatible.length == 1
            ) {
              game.props.platform.xseries = true;
              game.props.platform.xone = false;
            }
          }

          game.props.platform.x360 = compatList.xbox360.includes(game.id);
          game.props.platform.xboxog = compatList.xboxOG.includes(game.id);

          /* sig comparison */

          // cloud gaming
          game.props.platform.cloud = regions[MARKET_NAME]["allCloud"].includes(
            game.id,
          );

          // ea play
          game.props.subscription.eaPlay =
            regions[MARKET_NAME]["eaplayAll"].includes(game.id) ||
            regions[MARKET_NAME]["eaplayConsole"].includes(game.id);

          // ea trial
          game.props.flags.isEATrial =
            regions[MARKET_NAME]["eagametrialsconsole"].includes(game.id) ||
            regions[MARKET_NAME]["eagametrialspc"].includes(game.id);

          // ubisoft access
          game.props.subscription.ubisoftConnect =
            regions[MARKET_NAME]["ubisoftconsole"].includes(game.id) ||
            regions[MARKET_NAME]["ubisoftpc"].includes(game.id);

          games.set(game.id, game);
        });
      });
    });

    queue.add(async function () {
      const filename = `${region[1].toLocaleLowerCase()}.games.json`;
      console.log(`+ Writing games data to ${filename}`);

      await writeFile(
        path.join(PUB_DIR, filename),
        JSON.stringify({ updated: Date.now(), list: [...games.values()] }),
      );
    });
  });

  queue.add(async function () {
    const OP_END = performance.now();
    console.log(`=== Done, run time: ${prettyMilliseconds(OP_END - OP_START)}`);
  });
});
