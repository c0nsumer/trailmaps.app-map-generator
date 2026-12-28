#!/bin/sh
# Check the JOSM support files against JOSM itself, with no JOSM installed.
#
#     tools/josm/check/run.sh
#
# It needs Docker and, the first time, the network: it builds a small image
# (a JDK and xmllint) and downloads JOSM's tested jar into tools/josm/dist/.
# Then, inside the container, it:
#
#   1. checks that everything, the zip included, is in step with kinds.py
#      (make.py --check runs on the host first);
#   2. validates the preset against JOSM's own tagging-preset.xsd;
#   3. loads the zip as a preset and as a paint style, and the validator
#      rules, with JOSM's classes; applies the style and the rules to the
#      example event and to check/mistakes.osm; and fails on any parse error,
#      missing icon, unreadable colour, warning in JOSM's log, or a validator
#      finding that the test file does not expect (or the lack of one it does);
#   4. renders both files with JOSM's renderer to dist/check-example.png and
#      dist/check-mistakes.png, to look at.
#
# Exit status is 0 only when every step passes.
set -eu

here=$(cd "$(dirname "$0")" && pwd)
josm_dir=$(dirname "$here")
repo=$(cd "$josm_dir/../.." && pwd)
dist="$josm_dir/dist"
image=trailmaps-josm-check
jar="$dist/josm-tested.jar"

python3 "$josm_dir/make.py" --check

mkdir -p "$dist"
docker build -q -t "$image" "$here" > "$dist/check-image.log" 2>&1 || { cat "$dist/check-image.log"; exit 1; }
if [ ! -f "$jar" ]; then
    echo "downloading JOSM"
    curl -fsSL -o "$jar.part" https://josm.openstreetmap.de/josm-tested.jar
    mv "$jar.part" "$jar"
fi

docker run --rm --user "$(id -u):$(id -g)" \
    -v "$josm_dir:/josm-files:ro" \
    -v "$repo/configs/example:/example:ro" \
    -v "$dist:/dist" \
    "$image" sh -eu -c '
        export HOME=/tmp
        work=/tmp/work
        mkdir -p $work/style && cd $work
        unzip -q -o /dist/josm-tested.jar data/tagging-preset.xsd styles/standard/elemstyles.mapcss REVISION
        echo "JOSM r$(sed -n "s/^Revision: //p" REVISION)"

        xmllint --noout --schema data/tagging-preset.xsd /josm-files/trailmaps-event-preset.xml

        javac -cp /dist/josm-tested.jar -d . /josm-files/check/Check.java
        java -Djava.awt.headless=true -cp /dist/josm-tested.jar:. Check \
            /josm-files/trailmaps-event-josm.zip /josm-files/trailmaps-event.validator.mapcss \
            /example/example-event.osm /josm-files/check/mistakes.osm /josm-files/css_colors.py

        # The render command takes one style, so JOSM standard style and ours are joined.
        cp -r /josm-files/icons style/icons
        cat styles/standard/elemstyles.mapcss /josm-files/trailmaps-event.mapcss > style/style.mapcss
        render() {
            java -Djava.awt.headless=true -jar /dist/josm-tested.jar render \
                -i $1 -s style/style.mapcss -z $3 --bounds $4 -o /dist/$2 > render.log 2>&1 \
                || { cat render.log; exit 1; }
            echo "rendered dist/$2"
        }
        render /example/example-event.osm check-example.png 17 -83.0925,43.6036,-83.0815,43.6108
        render /josm-files/check/mistakes.osm check-mistakes.png 19 -83.0902,43.6036,-83.0850,43.6060
    '
