// Loads the zip the way JOSM does, as a tagging preset, as a map paint style,
// and as validator rules, applies the style and the rules to every object of
// each .osm file, and fails on anything JOSM complains about. Run by
// check/run.sh.

import java.io.FileInputStream;
import java.util.ArrayList;
import java.util.Collection;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;

import org.openstreetmap.josm.data.osm.DataSet;
import org.openstreetmap.josm.data.osm.OsmPrimitive;
import org.openstreetmap.josm.data.preferences.JosmBaseDirectories;
import org.openstreetmap.josm.data.preferences.JosmUrls;
import org.openstreetmap.josm.data.preferences.sources.SourceEntry;
import org.openstreetmap.josm.data.preferences.sources.SourceType;
import org.openstreetmap.josm.data.projection.ProjectionRegistry;
import org.openstreetmap.josm.data.projection.Projections;
import org.openstreetmap.josm.data.validation.TestError;
import org.openstreetmap.josm.data.validation.tests.MapCSSTagChecker;
import org.openstreetmap.josm.gui.mappaint.Cascade;
import org.openstreetmap.josm.gui.mappaint.MapPaintStyles;
import org.openstreetmap.josm.gui.mappaint.MultiCascade;
import org.openstreetmap.josm.gui.mappaint.mapcss.MapCSSStyleSource;
import org.openstreetmap.josm.gui.tagging.presets.TaggingPreset;
import org.openstreetmap.josm.gui.tagging.presets.TaggingPresetReader;
import org.openstreetmap.josm.io.CachedFile;
import org.openstreetmap.josm.io.OsmReader;
import org.openstreetmap.josm.spi.preferences.Config;
import org.openstreetmap.josm.spi.preferences.MemoryPreferences;
import org.openstreetmap.josm.tools.Logging;

public class Check {
    public static void main(String[] args) throws Exception {
        String zip = args[0];
        String validator = args[1];
        List<String> problems = new ArrayList<>();

        Config.setPreferencesInstance(new MemoryPreferences());
        Config.setBaseDirectoriesProvider(JosmBaseDirectories.getInstance());
        Config.setUrlsProvider(JosmUrls.getInstance());
        ProjectionRegistry.setProjection(Projections.getProjectionByCode("EPSG:3857"));
        Logging.setLogLevel(Logging.LEVEL_WARN);

        // The preset. Its icons load in the background, so give them a moment.
        Collection<TaggingPreset> presets = TaggingPresetReader.readAll(zip, true);
        Thread.sleep(2000);
        int items = 0;
        for (TaggingPreset preset : presets) {
            if (preset.iconName == null) {
                continue;
            }
            items++;
            if (preset.getIcon() == null) {
                problems.add("preset '" + preset.getRawName() + "': icon " + preset.iconName + " did not load");
            }
        }
        System.out.println("preset: " + items + " entries with icons");

        // The style.
        String entry;
        try (CachedFile file = new CachedFile(zip)) {
            entry = file.findZipEntryPath("mapcss", "style");
        }
        if (entry == null) {
            problems.add("no .mapcss in " + zip);
        }
        MapCSSStyleSource style = new MapCSSStyleSource(
                new SourceEntry(SourceType.MAP_PAINT_STYLE, zip, true, entry, "check", "check", true));
        style.loadStyleSource();
        for (Throwable error : style.getErrors()) {
            problems.add("style: " + error);
        }
        for (String warning : style.getWarnings()) {
            problems.add("style: " + warning);
        }
        System.out.println("style: " + style.rules.size() + " rules");

        // The validator rules. JOSM leaves the informational ones off by default.
        Config.getPref().putBoolean("validator.other", true);
        MapCSSTagChecker checker = new MapCSSTagChecker();
        MapCSSTagChecker.ParseResult rules = checker.addMapCSS(validator);
        for (Throwable error : rules.parseErrors) {
            problems.add("validator: " + error);
        }
        System.out.println("validator: " + rules.parseChecks.size() + " rules");

        // The style on each file: every icon it asks for must load.
        for (int i = 2; i < args.length; i++) {
            DataSet data = OsmReader.parseDataSet(new FileInputStream(args[i]), null);
            int styled = 0;
            for (OsmPrimitive primitive : data.allPrimitives()) {
                MultiCascade cascades = new MultiCascade();
                style.apply(cascades, primitive, 1.0, false);
                boolean any = false;
                for (Map.Entry<String, Cascade> layer : cascades.getLayers()) {
                    if ("*".equals(layer.getKey())) {
                        continue;
                    }
                    Cascade cascade = layer.getValue();
                    Object icon = cascade.get("icon-image");
                    if (icon instanceof MapPaintStyles.IconReference
                            && MapPaintStyles.getIcon((MapPaintStyles.IconReference) icon, -1, -1) == null) {
                        problems.add(args[i] + ": " + primitive.getPrimitiveId() + " asks for an icon that did not load: " + icon);
                    }
                    Object tile = cascade.get("repeat-image");
                    if (tile instanceof MapPaintStyles.IconReference
                            && MapPaintStyles.getIcon((MapPaintStyles.IconReference) tile, -1, -1) == null) {
                        problems.add(args[i] + ": " + primitive.getPrimitiveId() + " asks for an image that did not load: " + tile);
                    }
                    for (String key : new String[] {"color", "fill-color", "symbol-fill-color", "text-halo-color"}) {
                        if (cascade.get(key) != null && cascade.get(key, null, java.awt.Color.class) == null) {
                            problems.add(args[i] + ": " + primitive.getPrimitiveId() + " has a " + key + " JOSM cannot read: " + cascade.get(key));
                        }
                    }
                    // What the test file says a point should draw as.
                    String ink = primitive.get("check:ink");
                    if (ink != null && icon != null && "default".equals(layer.getKey())
                            && !icon.toString().contains("-" + ink + ".svg")) {
                        problems.add(args[i] + ": '" + primitive.get("name") + "' should take the " + ink + " glyph, got " + icon);
                    }
                    String fill = primitive.get("check:fill");
                    java.awt.Color drawn = cascade.get("symbol-fill-color", null, java.awt.Color.class);
                    if (fill != null && drawn != null
                            && !fill.equalsIgnoreCase(String.format("#%02X%02X%02X", drawn.getRed(), drawn.getGreen(), drawn.getBlue()))) {
                        problems.add(args[i] + ": '" + primitive.get("name") + "' should be filled " + fill + ", got " + drawn);
                    }
                    any |= !"Cascade{ }".equals(cascade.toString());
                }
                if (any) {
                    styled++;
                }

                // What the test file says a way's course bands and route label are.
                String bands = primitive.get("check:bands");
                if (bands != null) {
                    java.util.TreeMap<Float, String> byWidth = new java.util.TreeMap<>();
                    for (Map.Entry<String, Cascade> layer : cascades.getLayers()) {
                        Float width = layer.getValue().get("width", null, Float.class);
                        java.awt.Color color = layer.getValue().get("color", null, java.awt.Color.class);
                        if (layer.getKey().startsWith("tm_course_") && width != null && color != null) {
                            byWidth.put(width, String.format("#%02X%02X%02X", color.getRed(), color.getGreen(), color.getBlue()));
                        }
                    }
                    String drawn = String.join(",", byWidth.values());
                    if (!bands.equalsIgnoreCase(drawn)) {
                        problems.add(args[i] + ": '" + primitive.get("name") + "' should have the bands " + bands + ", got " + drawn);
                    }
                    boolean lane = cascades.hasLayer("tm_tape_lane") && cascades.getCascade("tm_tape_lane").get("repeat-image") != null;
                    boolean left = cascades.hasLayer("tm_tape_left") && cascades.getCascade("tm_tape_left").get("repeat-image") != null;
                    boolean right = cascades.hasLayer("tm_tape_right") && cascades.getCascade("tm_tape_right").get("repeat-image") != null;
                    String tape = lane ? "lane" : left && right ? "sides" : left || right ? "one side" : "";
                    if (!tape.equals(primitive.get("check:tape"))) {
                        problems.add(args[i] + ": '" + primitive.get("name") + "' should have the tape '" + primitive.get("check:tape") + "', got '" + tape + "'");
                    }
                    Cascade names = cascades.getCascade("tm_route_names");
                    String label = names == null ? "" : names.get("text", "", String.class);
                    if (!primitive.get("check:label").equals(label)) {
                        problems.add(args[i] + ": '" + primitive.get("name") + "' should be labelled '" + primitive.get("check:label") + "', got '" + label + "'");
                    }
                }
            }
            System.out.println(args[i] + ": " + styled + " objects styled");

            // The rules on each file. An object tagged check:flag=yes must be
            // flagged, and nothing else may be.
            checker.clear();
            checker.visit(data.allPrimitives());
            Set<OsmPrimitive> flagged = new HashSet<>();
            for (TestError error : checker.getErrors()) {
                // The first object is the one at fault; a member's event follows it.
                OsmPrimitive first = error.getPrimitives().iterator().next();
                flagged.add(first);
                System.out.println("  " + error.getSeverity() + ": " + error.getDescription()
                        + " [" + first.getPrimitiveId() + " " + first.get("name") + "]");
            }
            for (OsmPrimitive primitive : data.allPrimitives()) {
                boolean expected = "yes".equals(primitive.get("check:flag"));
                if (expected && !flagged.contains(primitive)) {
                    problems.add(args[i] + ": the validator should flag " + primitive.getPrimitiveId() + " " + primitive.getKeys());
                } else if (!expected && flagged.contains(primitive)) {
                    problems.add(args[i] + ": the validator should not flag " + primitive.getPrimitiveId() + " " + primitive.getKeys());
                }
            }
            System.out.println(args[i] + ": " + flagged.size() + " objects flagged by the validator");
        }

        // Anything JOSM logged at warning level or above along the way.
        for (String line : Logging.getLastErrorAndWarnings()) {
            problems.add("JOSM log: " + line);
        }

        for (String problem : problems) {
            System.out.println("PROBLEM " + problem);
        }
        System.out.println(problems.isEmpty() ? "OK" : problems.size() + " problem(s)");
        System.exit(problems.isEmpty() ? 0 : 1);
    }
}
