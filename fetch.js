import fetchRetry from "@adobe/node-fetch-retry";
import { mkdir, stat, writeFile } from "fs/promises";
import PQueue from "p-queue";
import path from "path";
import chunk from "chunk";
import prettyMilliseconds from "pretty-ms";

import GUID_LIST from "./meta/guids.json" assert { type: "json" };
import REGION_LIST from "./meta/regions.json" assert { type: "json" };
import LIST_URLS from "./meta/urls.json" assert { type: "json" };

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
        console.error(`Fetch error: ${error}`);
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
  console.log("-- COMPAT LIST");
  const req = await fetch(LIST_URLS.compat);
  const data = await req.text();

  const ogList = COMPAT_LIST_REGEX.XBOXOG.exec(data)[1];
  if (ogList != null) {
    try {
      compatList.xboxOG = JSON.parse(ogList);
      console.log(`Got ${compatList.xboxOG.length} XboxOG ids`);
    } catch (error) {
      console.error(`Cannot get XboxOG games id list: ${error}`);
    }
  }

  const x360List = COMPAT_LIST_REGEX.XBOX360.exec(data)[1];
  if (x360List != null) {
    try {
      compatList.xbox360 = JSON.parse(x360List);
      console.log(`Got ${compatList.xbox360.length} Xbox360 ids`);
    } catch (error) {
      console.error(`Cannot get Xbox360 games id list: ${error}`);
    }
  }

  const filename = `compat.json`;
  console.log(`Writing data to ${filename}`);

  await writeFile(
    path.join(PUB_DIR, filename),
    JSON.stringify(compatList, null, 2)
  );
}

console.log("-- CHANNELS DATA");

Object.entries(REGION_LIST).forEach((region) => {
  regions[region[1]] ??= {};

  Object.entries(GUID_LIST).forEach((cat) => {
    cat[1].split(",").forEach((guid) =>
      queue.add(async function () {
        console.log(`Getting ${cat[0]} GUIDs for ${region[1]} market.`);

        const jsonData = await fetch(
          `https://catalog.gamepass.com/sigls/v2?id=${guid}&language=${region[0]}&market=${region[1]}`
        );
        const data = await jsonData.json(); // [{suglId: "guid", title: "title"}, ...{ id: "guid" }]
        if (!Array.isArray(data))
          throw new Error(`${cat[0]} sigl data is not an array!`);

        regions[region[1]][cat[0]] ??= [];
        regions[region[1]][cat[0]] = [
          ...regions[region[1]][cat[0]],
          ...data.filter((d) => d.id != null).map((d) => d.id),
        ];
      })
    );
  });

  queue.add(async function () {
    const list = [
      ...new Set(
        Object.entries(regions[region[1]])
          .filter((cat) => cat[0].startsWith("subsxgpchannel")) // use only game pass channels
          .flat(2)
      ),
    ];
    idsToFetch[region[1]] = chunk(list, 20);

    console.log(`fetched ~${list.length} unique ids for ${region[0]} market.`);

    const filename = `${region[1]}.sig.json`;
    console.log(`Writing data to ${filename}`);

    await writeFile(
      path.join(PUB_DIR, filename),
      JSON.stringify(regions[region[1]], null, 2)
    );
  });
});

queue.add(function () {
  console.log("-- GAMES DATA");

  Object.entries(REGION_LIST).forEach((region) => {
    const MARKET_NAME = region[1];
    const games = new Map();

    idsToFetch[region[1]].forEach((ids, n) => {
      queue.add(async function () {
        console.log(
          `Getting games data chunk ${n + 1}/${
            idsToFetch[region[1]].length
          } for ${MARKET_NAME} market.`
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
            } for ${MARKET_NAME} market.`
          );

        data.Products.forEach((prod) => {
          if (games.has(prod.ProductId)) return;
          const game = {
            id: prod.ProductId,
            meta: {
              dev: prod.LocalizedProperties[0]?.DeveloperName,
              pub: prod.LocalizedProperties[0]?.PublisherName,
              cover: {
                box: prod.LocalizedProperties[0]?.Images.find(
                  (i) => i.ImagePurpose == "BoxArt"
                ),
                branded: prod.LocalizedProperties[0]?.Images.find(
                  (i) => i.ImagePurpose == "BrandedKeyArt"
                ),
              },
              title: prod.LocalizedProperties[0]?.ProductTitle,
              titleShort: prod.LocalizedProperties[0]?.ShortTitle,
              sub: {
                eaPlay: false,
                ubisoftConnect: false,
              },
            },
            market: {
              release: prod.MarketProperties[0]?.OriginalReleaseDate,
              age: prod.MarketProperties[0]?.MinimumUserAge,
            },
            props: {
              features: prod.Properties?.Attributes,
              category: prod.Properties?.Categories,
              flags: {
                demo: !!prod.Properties?.isDemo,
                goldLive: !!prod.Properties?.XboxLiveGoldRequired,
                hasDLC: !!prod.Properties?.HasAddOns,
                eaTrial: false,
              },
              platform: {
                pc: false,
                xbox: false,
                cloud: false,

                xboxog: false,
                x360: false,
                xone: false,
                xseries: false,

                optimized: prod.Properties?.XboxConsoleGenOptimized,
                compatible: prod.Properties?.XboxConsoleGenCompatible,
              },
            },
            type: prod.ProductType,
            purchasable: false,
          };

          // let tempea = false;
          // if (prod.LocalizedProperties[0].EligibilityProperties != null)
          //   prod.LocalizedProperties[0].EligibilityProperties.Affirmations.forEach(
          //     (aff) => {
          //       if (aff.Description.toLowerCase().includes("ea access"))
          //         tempea = true;
          //     }
          //   );

          prod.DisplaySkuAvailabilities.forEach((sku) => {
            sku.Availabilities.forEach((av, i) => {
              if (av.Actions.includes("Purchase")) {
                game.purchasable = true;

                // getting platforms
                av.Conditions.ClientConditions.AllowedPlatforms.forEach(
                  (plat) => {
                    if (plat.PlatformName === "Windows.Xbox")
                      game.props.platform.xbox = true;

                    if (plat.PlatformName === "Windows.Desktop")
                      game.props.platform.pc = true;
                  }
                );
              }

              // if (
              //   av.Actions.includes("Purchase") &&
              //   (av.OrderManagementData.Price.MSRP != 0 ||
              //     (av.OrderManagementData.Price.MSRP == 0 &&
              //       av.OrderManagementData.Price.ListPrice == 0)) &&
              //   !sku.Sku.Properties.IsTrial
              // )
              //   if (tempea && av.Actions.length == 2)
              //     game.meta.sub.eaPlay = true;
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
            game.id
          );

          // ea play
          game.meta.sub.eaPlay =
            regions[MARKET_NAME]["eaplayAll"].includes(game.id) ||
            regions[MARKET_NAME]["eaplayConsole"].includes(game.id);

          // ea trial
          game.props.flags.eaTrial =
            regions[MARKET_NAME]["eagametrialsconsole"].includes(game.id) ||
            regions[MARKET_NAME]["eagametrialspc"].includes(game.id);

          // ubisoft access
          game.meta.sub.ubisoftConnect =
            regions[MARKET_NAME]["ubisoftconsole"].includes(game.id) ||
            regions[MARKET_NAME]["ubisoftpc"].includes(game.id);

          games.set(game.id, game);
        });
      });
    });

    queue.add(async function () {
      const filename = `${region[1]}.games.json`;
      console.log(`Writing data to ${filename}`);

      await writeFile(
        path.join(PUB_DIR, filename),
        JSON.stringify(Object.fromEntries(games), null, 2)
      );
    });
  });

  queue.add(async function () {
    console.log(`Making an update.timestamp file`);
    await writeFile(
      path.join(PUB_DIR, "update.timestamp"),
      Date.now().toString()
    );

    const OP_END = performance.now();
    console.log(
      `Fetch done by ${prettyMilliseconds(OP_END - OP_START, {
        verbose: true,
      })}`
    );
  });
});
