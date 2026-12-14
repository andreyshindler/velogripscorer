package com.velogrip.rfid;

import android.app.Activity;
import android.content.Intent;
import android.view.Menu;
import android.view.MenuItem;
import android.widget.PopupMenu;
import android.widget.TextView;

/**
 * The setup wizard's shared header navigation. Each step's title carries a ▾;
 * tapping it drops down a "Navigate back to" list of every earlier step, so the
 * organizer can jump straight to any of them. Jumping brings the existing
 * screen forward (and closes the ones above it) rather than stacking a copy.
 */
public final class WizardNav {

    // The setup order (VeloGrip Next). Index = position; earlier steps have
    // lower indices. The console follows the reader step and holds the start.
    static final Class<?>[] ACTIVITIES = {
            MainActivity.class,
            SelectStartListActivity.class,
            RaceSetupActivity.class,
            ChipTimingActivity.class,
            StartListActivity.class,
    };
    static final int[] TITLES = {
            R.string.nav_home,
            R.string.select_startlist_title,
            R.string.race_setup_title,
            R.string.reader_title,
            R.string.start_list_title,
    };

    public static final int SELECT_START_LIST = 1;
    public static final int RACE_SETUP = 2;
    public static final int CHIP_TIMING = 3;
    public static final int START_LIST = 4;

    private WizardNav() { }

    /** Sets the header title (with a ▾) and its "navigate back to" dropdown. */
    public static void attach(final Activity activity, final int currentIndex) {
        TextView title = activity.findViewById(R.id.headerTitle);
        title.setText(activity.getString(TITLES[currentIndex]) + "  ▾");
        title.setOnClickListener(v -> {
            PopupMenu menu = new PopupMenu(activity, title);
            MenuItem header = menu.getMenu().add(Menu.NONE, -1, 0, activity.getString(R.string.navigate_back_to));
            header.setEnabled(false);
            for (int i = currentIndex - 1; i >= 0; i--) {
                menu.getMenu().add(Menu.NONE, i, currentIndex - i, activity.getString(TITLES[i]));
            }
            menu.setOnMenuItemClickListener(item -> {
                int idx = item.getItemId();
                if (idx < 0) return false;
                Intent intent = new Intent(activity, ACTIVITIES[idx]);
                intent.addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP | Intent.FLAG_ACTIVITY_SINGLE_TOP);
                activity.startActivity(intent);
                return true;
            });
            menu.show();
        });
    }
}
