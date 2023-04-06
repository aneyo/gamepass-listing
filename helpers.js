const STORE_LINK_REGEX = {
  SEPARATOR: /\s/g,
  TRIMMER: /[^a-z0-9-]/gi,
};

export const GetStoreLink = (id, title, lang) =>
  `https://www.xbox.com/${lang}/games/store/${title
    .toLowerCase()
    .replace(STORE_LINK_REGEX.SEPARATOR, "-")
    .replace(STORE_LINK_REGEX.TRIMMER, "")}/${id}`;

export const MapImageData = (imageData) =>
  imageData != null
    ? {
        type: imageData.ImagePurpose,
        width: imageData.Width,
        height: imageData.Height,
        hash: imageData.UnscaledImageSHA256Hash,
        url: imageData.Uri,
      }
    : null;

export const FindImages = (data, ...types) => {
  if (data == null) return {};
  return Object.fromEntries(
    data
      .filter((image) => types.includes(image.ImagePurpose))
      .map(MapImageData)
      .map((image) => [
        image.type[0].toLowerCase() + image.type.slice(1),
        image,
      ])
  );
};
